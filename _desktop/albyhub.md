---
title: Alby Hub
appId: albyhub
authors:
- danny
released: 2024-07-05
discontinued: 
updated: 2026-12-23
version: 1.24.11
binaries: https://github.com/getAlby/hub/releases
provider: Alby Inc.
providerWebsite: https://getalby.com/
website: https://albyhub.com/
repository: https://github.com/getAlby/hub
bugbounty: 
meta: ok
verdict: sourceavailable
date: 2027-01-02
twitter: getAlby
social: 
builds: 
features:
- foss
- ln
- ownFullNode
- ownLN

---

<div class="alertBox"><div>⚠️ <b>Warning (2027-01-02): security incident at Alby.</b> Alby reports: "Attackers have gained access to some of our systems. Hosted Alby Hub instances are affected. We have shut down Alby services." Alby is still investigating. As of 2027-01-02, its report does not say whether money was taken, or whether Hubs that people run themselves are affected.<br><br><b>User reports, not confirmed by Alby:</b> users say that coins were stolen from Hubs hosted by Alby, and at least one user reports a loss on a Hub they run themselves (<a href="https://stacker.news/items/1640493">Stacker News</a>).<br><br>Read <a href="https://alby.instatus.com/cmydvj1ps051a1rntr53c4q8j">Alby's report</a> and check <a href="https://alby.instatus.com/">Alby's status page</a> before you use your Hub.</div></div>

## App Description

Alby Hub is a Bitcoin and Lightning wallet with its own Lightning node inside. Other apps can connect to it and ask it to make or receive payments, within limits the user sets. It works with Alby's phone app, among others:

{% include walletLink.html wallet='android/com.getalby.mobile' verdict='true' %}

There are two ways to use it:

- **You run it yourself.** You install it on your own computer, home server or rented server. This page covers all of these: the desktop program for Linux, macOS and Windows, the server files for Linux and macOS, and the [Docker image](https://github.com/getAlby/hub/pkgs/container/hub).
- **Alby hosts it for you.** You pay Alby, and your Hub runs on Alby's servers ("Alby Cloud"). You open it in your browser.

Both use the Alby Hub software. What changes is whose computer it runs on, and that decides who can reach your keys. If you rent a server, the company you rent it from can reach them too.

## Versions 1.7.0 to 1.18.5 have a critical flaw

If you run one of these versions, update now. In September 2026, Alby announced "a critical vulnerability in Alby Hub v1.7.0–v1.18.5" for Hubs that can be reached from the internet. An attacker could "gain unauthorized access and send funds". Versions 1.19.0 and newer are not affected ([Alby's post](https://x.com/getAlby/status/2097574956049498150)).

If your Hub ran one of these versions and could be reached from the internet, Alby also says to change your unlock password and delete the app connections after the update.

## Who holds the keys?

### The version you run yourself: you do

During setup, Alby Hub creates a 12-word recovery phrase on your side: in the desktop program, or in your browser if you use the server files or the Docker image ([source code](https://github.com/getAlby/hub/blob/v1.24.11/frontend/src/screens/setup/node/LDKForm.tsx#L14-L20)). It is saved on the computer or server your Hub runs on, encrypted with your unlock password ([source code](https://github.com/getAlby/hub/blob/v1.24.11/api/api.go#L1780-L1786)). Alby says the phrase is "only decrypted in-memory in order to run the lightning node" ([README](https://github.com/getAlby/hub/blob/v1.24.11/README.md#encryption)), and: "Only you have access to these keys. We cannot help you to recover it." ([Alby's guide](https://guides.getalby.com/user-guide/alby-hub/faq/how-can-i-backup-my-keys)). The code we read agrees with this.

You can also link your Hub to an Alby account. That is optional. It does not give Alby your recovery phrase, but it does let the Alby account ask your Hub to make payments, up to a budget you choose ([source code](https://github.com/getAlby/hub/blob/v1.24.11/alby/alby_oauth_service.go#L578-L623)). The first budget choice on the screen is 250,000 sats per week ([source code](https://github.com/getAlby/hub/blob/v1.24.11/frontend/src/components/connections/AlbyConnectionCard.tsx#L63-L65)).

### The version Alby hosts: you have to trust Alby

Alby says you alone hold the keys here too: "Only you can decrypt and access its data even if your Hub is running in the cloud." ([Alby's guide](https://guides.getalby.com/user-guide/alby-hub/faq/how-can-i-migrate-alby-hub-to-a-different-machine)). Its terms say: "With respect to the Products, Alby does not receive or store the unlock password, nor any recovery phrase or private keys", with Alby Hub listed as one of the Products, and: "you retain full ownership of the self-custodial Alby Hub when you use it with Alby Cloud" ([terms, copy from 2026-11-08](https://web.archive.org/web/20261108134941/https://getalby.com/terms-of-service)).

The published code shows why that is a promise and not a protection. When you set up a Hub in your browser, the browser creates the recovery phrase and sends it, together with your unlock password, to the server the Hub runs on ([source code](https://github.com/getAlby/hub/blob/v1.24.11/frontend/src/screens/setup/SetupFinish.tsx#L122-L136)). When you unlock a Hub in your browser, the browser sends your unlock password to that server again ([source code](https://github.com/getAlby/hub/blob/v1.24.11/http/http_service.go#L317-L347)). The server then decrypts the recovery phrase in its own memory to run the node ([source code](https://github.com/getAlby/hub/blob/v1.24.11/service/start.go#L408-L409)). On a hosted Hub, that server belongs to Alby. Whoever controls it, be it Alby or an attacker, can change the program, read the password or the phrase, and spend the money.

We can't see how Alby runs its servers, so this is our conclusion from the code, not something Alby has said. Treat a hosted Hub as {% include verdictBadge.html verdict="custodial" type='short' %}, whatever verdict this page gives.

### The difference in short

| | You run it yourself | Alby hosts it |
|---|---|---|
| Where the program runs | On a computer you control | On Alby's servers |
| Where your password is typed in and used | On your own computer or server | Sent to Alby's server |
| Who could take the keys | Someone who breaks into your computer or server | Alby, or someone who breaks into its servers |
| Who chooses the program version | You | Alby |

## Analysis

The verdict on this page is for the Alby Hub you run yourself: the desktop program, the server files and the Docker image.

- It sends and receives bitcoin, so it is a wallet.
- The user holds the recovery phrase in the default setup, so it is not custodial.
- The code is on [GitHub](https://github.com/getAlby/hub) under the Apache 2.0 license, and release 1.24.11 comes with a signed list of checksums for the desktop and server files. The Docker image is not on that list; its [build file](https://github.com/getAlby/hub/blob/v1.24.11/Dockerfile) is public too.

That makes the Alby Hub you run yourself {% include verdictBadge.html verdict="sourceavailable" type='short' %}. We have not tried to build any of these files yet.

A reproducible build would show that the file or image you run matches the public code. It would say nothing about the program Alby runs on its servers.

### Other setups inside the program

"Advanced Setup" offers other ways to hold the money. Two of them change who you trust, and the program says so on screen ([source code](https://github.com/getAlby/hub/blob/v1.24.11/frontend/src/screens/setup/SetupSecurity.tsx#L59-L120)):

- **Cashu:** "Your funds are owned by the cashu mint - use at your own risk with only small amounts!" This is {% include verdictBadge.html verdict="ecash" type='short' %}.
- **Bark (Ark):** "Bark is in beta - use at your own risk!" and "Unilateral exit is not implemented in Alby Hub yet". Without that exit, the program itself offers no way to get the money out if the Ark server stops working with you. Alby adds: "You will need to take your hub wallet data and execute the exit yourself." Don't count this balance as self-custodial.

{% include featureEvidence.html feature="foss" quote="Apache License" source="[License file](https://github.com/getAlby/hub/blob/v1.24.11/LICENSE)" comment="Version 2.0, an OSI-approved license." %}

{% include featureEvidence.html feature="ln" quote="By default Alby Hub uses the embedded LDK based lightning node." source="[GitHub README](https://github.com/getAlby/hub/blob/v1.24.11/README.md#supported-backends)" %}

{% include featureEvidence.html feature="ownFullNode" quote="Use your own bitcoind as the chain source instead of electrum or esplora" source="[GitHub README](https://github.com/getAlby/hub/blob/v1.24.11/README.md#chain-source)" comment="Set through environment variables. By default the program uses Alby's Electrum server." %}

{% include featureEvidence.html feature="ownLN" quote="Optionally it can be configured to use an external node" source="[GitHub README](https://github.com/getAlby/hub/blob/v1.24.11/README.md#supported-backends)" comment="The README lists LND, CLN and phoenixd." %}
