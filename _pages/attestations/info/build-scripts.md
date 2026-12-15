---
layout: archive
title: "Build Scripts for Reproducible Verifications"
permalink: /build-scripts/
---

<div class="info-landing-page guide-page">

<div class="contribute-hero">
  <p class="contribute-lead">
    Every automatic <a href="/verifications/">build verification</a> starts with a build script written by a member of our community. A verifier reproduces a wallet once, attaches the script to their verification on Nostr, and from then on the <a href="/automated-build-server/">Automated Build Server</a> (ABS) runs that script for every new version.
  </p>
  <p class="contribute-lead">
    This page says what a script must do so the ABS can run it unattended, and what developers can do so their app can be reproduced at all.
  </p>
</div>

<section class="guide-section" id="community-scripts">
  <h2>Scripts come from our users</h2>

  <ol class="guide-steps">
    <li>
      <h3>A verifier writes the script</h3>
      <p>It builds the wallet from its published source and compares the result with the binary users download.</p>
    </li>
    <li>
      <h3>It is published with a verification</h3>
      <p>The script is attached to a signed verification on Nostr. Anyone can download it and run it on their own computer.</p>
    </li>
    <li>
      <h3>The ABS reuses it</h3>
      <p>When a new binary or version of that wallet appears, the ABS runs the script and publishes the result as WalletScrutiny Bot, crediting the script's author.</p>
    </li>
  </ol>

  <p>The ABS runs scripts on our own server, so it only reuses scripts from <strong>approved verifiers</strong>, and only for the same wallet and platform. It tries the three newest such scripts, newest first. If you want to write scripts, come to the <a href="https://discord.gg/yCNdcSJw9k" target="_blank" rel="noopener noreferrer">WalletScrutiny Discord</a>: we help with the first ones, and that is where to ask about becoming an approved verifier.</p>
</section>

<section class="guide-section" id="requirements">
  <h2>What a build script must do</h2>

  <p>These rules apply to Android, desktop and hardware wallets. iPhone apps differ; see <a href="#iphone">iPhone apps</a> below.</p>

  <h3>The file</h3>
  <ul>
    <li>One file whose name ends in <code>build.sh</code>. The ABS downloads only that attachment, so everything else the script needs must be fetched by it, pinned to a commit or hash.</li>
    <li>At most 48,235 bytes, so it fits in a Nostr file attachment.</li>
    <li>A <code>SCRIPT_VERSION="v1.0.0"</code> line, raised with every change.</li>
  </ul>

  <h3>The build</h3>
  <ul>
    <li>The build runs inside <code>podman</code>, <code>docker</code> or <code>nix</code> (with flakes). Those must be the only requirements on the machine.</li>
    <li>No <code>sudo</code>, nothing installed on the host, nothing written outside the folder the script runs in.</li>
    <li>No phone or hardware device connected.</li>
    <li>Source, base images and downloads are pinned: a release tag or commit, an image digest, a checksum.</li>
    <li>It finishes within 6 hours.</li>
    <li>Several builds of the same wallet (other architectures or file types) may run at once. Name containers, images and folders after the version, architecture and type so they do not collide.</li>
  </ul>

  <h3 id="how-it-is-called">How it is called</h3>
  <ul>
    <li><strong>Android:</strong> <code>--binary &lt;file or folder&gt;</code>, the APK a user registered, or a folder when the app comes as several split APKs.</li>
    <li><strong>Desktop and hardware:</strong> <code>--version &lt;version&gt; --arch &lt;architecture&gt; --type &lt;type&gt;</code>, plus <code>--binary</code> when a user registered the file. The architectures and types come from the <code>builds</code> list in the wallet's file on GitLab (see <a href="https://gitlab.com/walletscrutiny/walletScrutinyCom/-/blob/master/docs/script_verifications.md#wallet-files" target="_blank" rel="noopener noreferrer">Wallet files</a>).</li>
    <li>The ABS sets <code>GITHUB_TOKEN</code> to a read-only token, only to avoid GitHub's rate limits.</li>
  </ul>

  <h3>The result</h3>
  <p>The script writes <code>COMPARISON_RESULTS.yaml</code> next to itself:</p>
  <pre><code>script_version: v1.0.0
verdict: reproducible
notes: |
  Expected differences (do not affect the verdict):
  - META-INF/*: Google Play signing files</code></pre>
  <ul>
    <li><code>verdict</code> is <code>reproducible</code>, <code>not_reproducible</code> or <code>ftbfs</code> (failed to build from source).</li>
    <li><code>notes</code> is optional and is published with the verification. Use it to name the differences and why they do not count.</li>
    <li>When the ABS builds a new release without a registered file, it does not know the official binary's hash. List the SHA-256 of each binary you compared under <code>hashes:</code>, or the result cannot be published.</li>
    <li>A verdict that is written is published, whatever the exit code.</li>
    <li>When the script cannot reach a verdict for a reason that is not the app's fault (a download fails, a server is down, a tool is missing), it exits non-zero <strong>without</strong> writing the file. The ABS tries again later and then moves on to the next script, instead of publishing a wrong verdict.</li>
  </ul>

  <h3>The recording is public</h3>
  <p>The ABS records everything the script prints and attaches the recording to the verification. Print what a reader needs to follow the build and the comparison, and never print a token or other secret.</p>
</section>

<section class="guide-section" id="developers">
  <h2>For developers</h2>

  <p>A script can only reproduce what the developer made reproducible. To let the ABS verify every release of your wallet automatically:</p>
  <ul>
    <li>Publish the full source of every release, tagged with the version users see.</li>
    <li>Build releases in a container or Nix environment that is in the repository, and document the command.</li>
    <li>Commit your lockfiles and download nothing unpinned during the build.</li>
    <li>Keep timestamps, build paths and machine names out of the binary.</li>
  </ul>
  <p>If you are unsure whether your app reproduces, ask us on <a href="https://discord.gg/yCNdcSJw9k" target="_blank" rel="noopener noreferrer">Discord</a>. A first script often shows exactly which file differs and why.</p>
</section>

<section class="guide-section" id="iphone">
  <h2>iPhone apps</h2>

  <p>iPhone apps are verified like Android apps: a verifier publishes a build script with a verification, and the ABS rebuilds every new version with it and compares the result with what the App Store delivers. Three things differ:</p>

  <ul>
    <li><strong>Nobody registers the App Store file.</strong> It is tied to the Apple account that downloaded it, so it cannot be shared. The ABS watches the App Store, downloads each new version itself and keeps it.</li>
    <li><strong>The build runs on a Mac.</strong> It needs Xcode, so the ABS sends the script to a GitHub-hosted Mac, with the same Xcode version Apple's copy was built with, and compares the unsigned app it builds.</li>
    <li><strong>The ABS writes the result, not the script.</strong> The script only builds the app; the comparison is the same for every iPhone app.</li>
  </ul>

  <h3>How the comparison works</h3>
  <p>The App Store's code is encrypted, but its signature holds a hash of every page of the code before encryption, and the rebuild is checked against those. Everything Apple's signing adds is ignored. Every other file must match, and the App Store copy must not be granted an entitlement (keychain groups, app groups, push, iCloud and so on) that its source does not declare.</p>

  <ul>
    <li><strong>Reproducible:</strong> every difference is one that the App Store or code signing makes.</li>
    <li><strong>Not reproducible:</strong> anything else differs, or the app has an entitlement its source does not declare. The recording names the files and entitlements.</li>
    <li><strong>Failed to build:</strong> the script ended with an error on the Mac.</li>
    <li><strong>Not published:</strong> nothing differed but a part could not be compared (for example an entitlements file was missing), or the build never got to run (for example the Xcode version is no longer on GitHub's Macs).</li>
  </ul>

  <h3>For iPhone developers</h3>
  <p>An app built twice by Xcode does not come out the same by default. To make yours reproducible:</p>
  <ul>
    <li>Publish the source of every release and tag it with the version the App Store shows.</li>
    <li>Build releases with a released Xcode that GitHub's macOS runners offer, and say which one. A version built with an Xcode the runners no longer have cannot be rebuilt.</li>
    <li>Pin what changes between machines: a fixed build folder, path remapping for the compilers (Swift and, if used, Rust or C), a fixed compiler batch count, and no timestamps or machine names in the app.</li>
    <li>Commit your lockfiles (<code>Package.resolved</code>, <code>Podfile.lock</code>, <code>Cargo.lock</code> and so on) and download nothing unpinned during the build.</li>
    <li>Keep each target's entitlements file in the repository, with exactly what the released app is granted.</li>
    <li>No symbolic links inside the app, and only plain file names (no line breaks or leading spaces).</li>
    <li>Document the build in the repository, ideally as one script that builds a tag.</li>
  </ul>
  <p>Gem Wallet's <a href="https://github.com/gemwalletcom/wallet/pull/2071" target="_blank" rel="noopener noreferrer">reproducible build</a> was the first to match the App Store and shows how this is done.</p>

  <h3>The iPhone build script</h3>
  <p>One file whose name ends in <code>build.sh</code>, attached to a verification with platform <code>ios</code>. It runs on a fresh Mac, in an empty folder, with the right Xcode already selected:</p>
  <pre><code>&lt;script&gt; --version &lt;version&gt; --build &lt;build number&gt; --output &lt;folder&gt;</code></pre>
  <ul>
    <li>It leaves exactly one unsigned <code>.app</code> folder in <code>&lt;folder&gt;</code>.</li>
    <li>Next to it, it leaves the entitlements file of each signed bundle, taken from the release's own source (the target's <code>CODE_SIGN_ENTITLEMENTS</code>) and named after the bundle: <code>Wallet.app.entitlements</code>, <code>Widget.appex.entitlements</code>. Without them the result is never published.</li>
    <li>It exits non-zero when the build fails. It writes no <code>COMPARISON_RESULTS.yaml</code>.</li>
    <li>It sets <code>SCRIPT_VERSION="v1.0.0"</code> on a line of its own.</li>
    <li>It gets no secrets or tokens, and the Mac is thrown away after the run.</li>
    <li>At most 48,235 bytes, like any other script.</li>
  </ul>
  <p><a href="https://gitlab.com/walletscrutiny/walletScrutinyCom/-/blob/master/external/build_server/ios/examples/com.gemwallet.ios_build.sh" target="_blank" rel="noopener noreferrer">Gem Wallet's script</a> shows the shape.</p>

  <h3>Publishing it</h3>
  <ol class="guide-steps">
    <li>
      <h3>Try it first</h3>
      <p>Approved verifiers can try a script against the App Store version on the build server before publishing it. <a href="mailto:info@WalletScrutiny.com">Write to us</a> for access.</p>
    </li>
    <li>
      <h3>Publish the verification</h3>
      <p>Once it reproduces, publish a verification with platform <code>ios</code>, the script attached, and as hash the SHA-256 of the app's main executable (not of the IPA, which carries the Apple account it was downloaded with).</p>
    </li>
    <li>
      <h3>The ABS takes over</h3>
      <p>From then on, the ABS builds every new App Store version with your script.</p>
    </li>
  </ol>
  <p>The technical details are in the <a href="https://gitlab.com/walletscrutiny/walletScrutinyCom/-/blob/master/external/build_server/ios/README.md" target="_blank" rel="noopener noreferrer">iOS README</a> on GitLab.</p>
</section>

</div>
