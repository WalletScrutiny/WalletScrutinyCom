---
layout: archive
title: "Build Verifications on Nostr"
permalink: /verifications/
---

<div class="info-landing-page guide-page">

<div class="contribute-hero">
  <p class="contribute-lead">
    Community members independently reproduce wallet binaries from source and publish signed results on Nostr.
    Explore existing verifications, register new assets, or start your own build verification.
  </p>
</div>

<div class="contribute-grid">
  <a class="contribute-card" href="/assets/">
    <span class="contribute-card__icon" aria-hidden="true">{% include icon.html name="folder-open" %}</span>
    <h2 class="contribute-card__title">Asset Registry</h2>
    <p class="contribute-card__desc">Browse wallet binaries registered on the network.</p>
    <span class="contribute-card__cta">Open registry {% include icon.html name="arrow-right" %}</span>
  </a>
  <a class="contribute-card" href="/reproduced/">
    <span class="contribute-card__icon" aria-hidden="true">{% include icon.html name="clipboard-check" %}</span>
    <h2 class="contribute-card__title">Reproduced Wallets &amp; Dependencies</h2>
    <p class="contribute-card__desc">See which wallet versions and the dependencies they ship were reproduced, and when.</p>
    <span class="contribute-card__cta">View list {% include icon.html name="arrow-right" %}</span>
  </a>
  <a class="contribute-card" href="/verifiers/">
    <span class="contribute-card__icon" aria-hidden="true">{% include icon.html name="handshake-angle" %}</span>
    <h2 class="contribute-card__title">Top Build Verifiers</h2>
    <p class="contribute-card__desc">See who is most active in reproducing wallet builds.</p>
    <span class="contribute-card__cta">View verifiers {% include icon.html name="arrow-right" %}</span>
  </a>
  <a class="contribute-card" href="/new_asset/">
    <span class="contribute-card__icon" aria-hidden="true">{% include icon.html name="plus" %}</span>
    <h2 class="contribute-card__title">Register New Asset</h2>
    <p class="contribute-card__desc">Add a binary that is not yet in the registry.</p>
    <span class="contribute-card__cta">Register asset {% include icon.html name="arrow-right" %}</span>
  </a>
  <a class="contribute-card" href="/new_verification/">
    <span class="contribute-card__icon" aria-hidden="true">{% include icon.html name="clipboard-check" %}</span>
    <h2 class="contribute-card__title">New Verification</h2>
    <p class="contribute-card__desc">Publish a signed build verification for a known binary.</p>
    <span class="contribute-card__cta">Start verification {% include icon.html name="arrow-right" %}</span>
  </a>
</div>

<section class="verifications-drop-panel" id="start">
  <h2>{% include icon.html name="download" %} Start with a binary</h2>
  <p class="bigScreenOnly">Drop a wallet binary here to look up existing verifications, calculate its SHA256 hash, or begin registering it.</p>
  <p class="smallScreenOnly">Select a wallet binary to look up existing verifications or calculate its SHA256 hash.</p>

  {% include /verifications/dragAndDropArea.html buttonMessage="Drop binary to verify" %}

  <div class="verifications-drop-notes">
    <p>If the <strong>binary is new to the network</strong>, you will be prompted to register it with product and source details so testers know what they are reproducing.</p>
    <p>If the <strong>binary is already known</strong>, you can view existing verifications, access build instructions, or publish your own.</p>
    <p class="note">Not every Bitcoin wallet has verifications yet. This is a community-driven effort.</p>
  </div>
</section>

<section class="guide-section" id="what-are">
  <h2>What are Nostr Build Verifications?</h2>

  <p>Nostr Build Verifications let anyone compile software from source, compare the result to a distributed binary, and share a signed public record of what they found. Verifiers can attach scripts and build logs so others can reproduce the work themselves.</p>

  <ul class="verifications-benefits">
    <li>{% include icon.html name="circle-check" %} Verify builds independently</li>
    <li>{% include icon.html name="share-nodes" %} Store results on decentralized Nostr relays</li>
    <li>{% include icon.html name="globe" %} Make verification outcomes publicly accessible</li>
    <li>{% include icon.html name="handshake-angle" %} Build trust through community participation</li>
  </ul>

  <p>Some verifications are created automatically by the <a href="/automated-build-server/">WalletScrutiny Automated Build Server</a>, which re-runs community-published <code>build.sh</code> scripts when new binaries are registered. To make your script eligible for automatic runs, see the <a href="/automated-build-server/">ABS documentation</a> and the <a href="https://gitlab.com/walletscrutiny/walletScrutinyCom/-/blob/master/docs/script_verifications.md" target="_blank" rel="noopener noreferrer">script rules on GitLab</a>.</p>
</section>

<section class="guide-section" id="how-it-works">
  <h2>How it works</h2>

  <ol class="guide-steps">
    <li>
      <h3>Find or register a binary</h3>
      <p>Look up a wallet binary in the <a href="/assets/">Asset Registry</a>, or drop a file above to register one that is not listed yet.</p>
    </li>
    <li>
      <h3>Build from source</h3>
      <p>Follow published build instructions or your own process to reproduce the binary locally.</p>
    </li>
    <li>
      <h3>Publish a signed verification</h3>
      <p>Post your result on Nostr with scripts, logs, and a reproducibility verdict for the community.</p>
    </li>
    <li>
      <h3>Others cross-check your work</h3>
      <p>Independent verifiers repeat the process, strengthening trust through reproducible evidence.</p>
    </li>
  </ol>
</section>

<section class="guide-section" id="iphone">
  <h2>Verifying iPhone apps</h2>

  <p>iPhone apps can be reproduced, and they are verified like Android apps: a verifier publishes a build script with a verification, and the <a href="/automated-build-server/">Automated Build Server</a> rebuilds every new version with it and compares the result with what the App Store delivers. Two things differ:</p>

  <ul>
    <li><strong>Nobody registers the App Store file.</strong> It is tied to the Apple account that downloaded it, so it cannot be shared. The build server downloads each new version itself and keeps it.</li>
    <li><strong>The build runs on a Mac.</strong> It needs Xcode, so the build server sends the script to a GitHub-hosted Mac and compares the unsigned app it builds.</li>
  </ul>

  <p>The App Store's code is encrypted, but its signature holds a hash of every page of the code before encryption, and the rebuild is checked against those. Everything Apple's signing adds is ignored. Every other file must match, and the app must not be granted an entitlement (keychain groups, app groups, push, iCloud and so on) that its source does not declare.</p>

  <h3>For developers</h3>
  <p>An app built twice by Xcode does not come out the same by default. To make yours reproducible:</p>
  <ul>
    <li>Publish the source of every release and tag it with the version the App Store shows.</li>
    <li>Build releases with a released Xcode that GitHub's macOS runners offer, and say which one.</li>
    <li>Pin what changes between machines: a fixed build folder, path remapping for the compilers (Swift and, if used, Rust or C), a fixed compiler batch count, and no timestamps or machine names in the app.</li>
    <li>Commit your lockfiles (<code>Package.resolved</code>, <code>Podfile.lock</code>, <code>Cargo.lock</code> and so on) and download nothing unpinned during the build.</li>
    <li>Keep each target's entitlements file in the repository, with exactly what the released app is granted.</li>
    <li>No symbolic links inside the app, and only plain file names.</li>
    <li>Document the build in the repository, ideally as one script that builds a tag.</li>
  </ul>
  <p>Gem Wallet's <a href="https://github.com/gemwalletcom/wallet/pull/2071" target="_blank" rel="noopener noreferrer">reproducible build</a> was the first to match the App Store and shows how this is done.</p>

  <h3>For verifiers</h3>
  <p>Write a build script, one file whose name ends in <code>build.sh</code>. It runs on a fresh Mac, in an empty folder, with the Xcode of the App Store version already selected:</p>
  <pre><code>&lt;script&gt; --version &lt;version&gt; --build &lt;build number&gt; --output &lt;folder&gt;</code></pre>
  <ul>
    <li>It leaves exactly one unsigned <code>.app</code> folder in <code>&lt;folder&gt;</code>.</li>
    <li>Next to it, it leaves the entitlements file of each signed bundle, taken from the release's own source and named after the bundle: <code>Wallet.app.entitlements</code>, <code>Widget.appex.entitlements</code>.</li>
    <li>It sets <code>SCRIPT_VERSION="v1.0.0"</code> on a line of its own and exits non-zero when the build fails.</li>
    <li>It gets no secrets, and it may be at most about 60,000 characters after gzip and base64.</li>
  </ul>
  <p><a href="https://gitlab.com/walletscrutiny/walletScrutinyCom/-/blob/master/external/build_server/ios/examples/com.gemwallet.ios_build.sh" target="_blank" rel="noopener noreferrer">Gem Wallet's script</a> shows the shape. Before you publish, try it against the App Store version on the build server: <a href="mailto:info@WalletScrutiny.com">write to us</a> for access. Once it reproduces, publish a verification with platform <code>ios</code>, the script attached, and as hash the SHA-256 of the app's main executable (not of the IPA, which carries the Apple account it was downloaded with). From then on the build server builds every new version with your script.</p>
  <p>The details, including what each result means, are in the <a href="https://gitlab.com/walletscrutiny/walletScrutinyCom/-/blob/master/external/build_server/ios/README.md" target="_blank" rel="noopener noreferrer">iOS README</a> on GitLab.</p>
</section>

<section class="guide-section" id="nostr-updates">
  <h2>Subscribe to verification updates on Nostr</h2>

  <p>When a new wallet build verification is published, <strong>WalletScrutiny Bot</strong> posts a short Nostr note with the app, version, platform, result, and a link back to this site. Follow the bot in your Nostr client:</p>

  <ul class="verifications-copy-list">
    <li class="verifications-copy-row">
      <span class="verifications-copy-row__label">Hex pubkey</span>
      <code class="verifications-copy-row__value" title="168b7a2cd8bb9205c3f574de540606d6f4c46717c5164f47373fdcce2b9cd335">168b7a2cd8bb9205c3f574de540606d6f4c46717c5164f47373fdcce2b9cd335</code>
      <button type="button" class="verifications-copy-btn" aria-label="Copy hex pubkey" onclick="navigator.clipboard.writeText('168b7a2cd8bb9205c3f574de540606d6f4c46717c5164f47373fdcce2b9cd335').then(() => { if (typeof showToast === 'function') showToast('Hex pubkey copied', 'success'); })">
        {% include icon.html name="copy" %}
      </button>
    </li>
    <li class="verifications-copy-row">
      <span class="verifications-copy-row__label">npub</span>
      <code class="verifications-copy-row__value" title="npub1z69h5txchwfqtsl4wn09gpsx6m6vgechc5ty73eh8lwvu2uu6v6sfwaukf">npub1z69h5txchwfqtsl4wn09gpsx6m6vgechc5ty73eh8lwvu2uu6v6sfwaukf</code>
      <button type="button" class="verifications-copy-btn" aria-label="Copy npub" onclick="navigator.clipboard.writeText('npub1z69h5txchwfqtsl4wn09gpsx6m6vgechc5ty73eh8lwvu2uu6v6sfwaukf').then(() => { if (typeof showToast === 'function') showToast('npub copied', 'success'); })">
        {% include icon.html name="copy" %}
      </button>
    </li>
  </ul>

  <p><a href="https://primal.net/p/npub1z69h5txchwfqtsl4wn09gpsx6m6vgechc5ty73eh8lwvu2uu6v6sfwaukf" target="_blank" rel="noopener noreferrer">WalletScrutiny Bot on Primal</a></p>

  <p class="note">You only need a Nostr account and a client that supports following other users. If you are new to Nostr, see <a href="/nostr/">getting started with Nostr</a>.</p>
</section>

<section class="guide-section" id="explore">
  <h2>Other ways to explore</h2>

  <div class="contribute-grid verifications-explore-grid">
    <a class="contribute-card" href="/assets/">
      <span class="contribute-card__icon" aria-hidden="true">{% include icon.html name="tags" %}</span>
      <h2 class="contribute-card__title">Browse the Asset Registry</h2>
      <p class="contribute-card__desc">View wallet binaries that have been added to the network.</p>
      <span class="contribute-card__cta">Browse assets {% include icon.html name="arrow-right" %}</span>
    </a>
    <a class="contribute-card" href="/verifiers/">
      <span class="contribute-card__icon" aria-hidden="true">{% include icon.html name="user-secret" %}</span>
      <h2 class="contribute-card__title">Top Build Verifiers</h2>
      <p class="contribute-card__desc">See the most active community members who verify wallet builds.</p>
      <span class="contribute-card__cta">View verifiers {% include icon.html name="arrow-right" %}</span>
    </a>
    <div class="contribute-card">
      <span class="contribute-card__icon" aria-hidden="true">{% include icon.html name="magnifying-glass" %}</span>
      <h2 class="contribute-card__title">Wallet Search</h2>
      <p class="contribute-card__desc">Use the search bar in the navigation to find verifications for a specific Bitcoin wallet.</p>
    </div>
  </div>
</section>

<div class="infoBox guide-note" id="prerequisites">
  <p><strong>View only:</strong> no extra tools are required.</p>
  <p><strong>Contribute:</strong> you need a Nostr browser extension to register assets or publish verifications. See <a href="/nostr/">getting started with Nostr</a>.</p>
</div>

<section class="guide-section" id="sha256-cli">
  <h2>Calculate SHA256 on the command line</h2>
  <p>When you register a new binary manually, you need its SHA256 hash. Dropping the file above calculates it automatically; otherwise use your terminal:</p>

  <ol class="guide-steps">
    <li>
      <h3>Linux or macOS</h3>
      <pre><code>sha256sum path/to/your/file</code></pre>
    </li>
    <li>
      <h3>Windows</h3>
      <pre><code>certutil -hashfile path\to\your\file SHA256</code></pre>
    </li>
  </ol>
</section>

</div>
