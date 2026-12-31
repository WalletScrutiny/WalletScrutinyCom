---
layout: archive
title: "Build Scripts for Reproducible Verifications"
permalink: /build-scripts/
---

<div class="info-landing-page guide-page">

<div class="contribute-hero">
  <p class="contribute-lead">
    A build script rebuilds a wallet from its published source and compares the result with the binary users download. A verifier attaches it to a <a href="/verifications/">verification</a> on Nostr, and from then on the <a href="/automated-build-server/">Automated Build Server</a> (ABS) runs it for every new version.
  </p>
</div>

<section class="guide-section" id="community-scripts">
  <h2>Scripts come from our users</h2>

  <p>Anyone can publish a script, and anyone can download it and run it. The ABS runs scripts on our own server, so it only reuses those of <strong>approved verifiers</strong>, for the same wallet and platform, and tries the three newest. It publishes each result as WalletScrutiny Bot, crediting the script's author.</p>

  <p>Not an approved verifier? Send us your script on the <a href="https://discord.gg/yCNdcSJw9k" target="_blank" rel="noopener noreferrer">WalletScrutiny Discord</a>: we test it and create the verification.</p>
</section>

<section class="guide-section" id="requirements">
  <h2>What a build script must do</h2>

  <p>These rules apply to Android, desktop and hardware wallets. For iPhone apps, see <a href="#iphone">below</a>.</p>

  <h3>The file</h3>
  <ul>
    <li>One file whose name ends in <code>build.sh</code>, at most 48,235 bytes. The ABS downloads nothing else: the script fetches whatever it needs.</li>
    <li>A <code>SCRIPT_VERSION="v1.0.0"</code> line, raised with every change.</li>
  </ul>

  <h3>The build</h3>
  <ul>
    <li>It runs inside <code>podman</code> (preferred), <code>docker</code> or <code>nix</code> (with flakes). The script may need nothing else on the machine. If a part of a macOS release can only be built on a Mac, <a href="#community-scripts">ask us first</a>: we build that part on a GitHub-hosted Mac.</li>
    <li>No <code>sudo</code>, no phone or hardware device, nothing written outside the folder the script runs in.</li>
    <li>Source, base images and downloads are pinned: a tag or commit, an image digest, a checksum.</li>
    <li>It finishes within 6 hours.</li>
    <li>Other architectures and file types of the same wallet may build at the same time. Name containers, images and folders after the version, architecture and type.</li>
  </ul>

  <h3 id="how-it-is-called">How it is called</h3>
  <ul>
    <li><strong>Android:</strong> <code>--binary &lt;file or folder&gt;</code>: the APK a user registered, or a folder of split APKs.</li>
    <li><strong>Desktop and hardware:</strong> <code>--version &lt;version&gt; --arch &lt;architecture&gt; --type &lt;type&gt;</code>, plus <code>--binary</code> when a user registered the file. Architectures and types come from the <code>builds</code> list in the wallet's file on GitLab (see <a href="https://gitlab.com/walletscrutiny/walletScrutinyCom/-/blob/master/docs/script_verifications.md#wallet-files" target="_blank" rel="noopener noreferrer">Wallet files</a>). Without that list, the ABS builds no new release.</li>
    <li><code>GITHUB_TOKEN</code> holds a read-only token, only to avoid GitHub's rate limits.</li>
  </ul>

  <h3>The result</h3>
  <p>The script writes <code>COMPARISON_RESULTS.yaml</code> next to itself:</p>
  <pre><code>script_version: v1.0.0
verdict: reproducible
notes: |
  Expected differences (do not affect the verdict):
  - META-INF/*: Google Play signing files</code></pre>
  <ul>
    <li><code>verdict</code> is <code>reproducible</code>, <code>not_reproducible</code> or <code>ftbfs</code> (failed to build from source). It is published whatever the exit code.</li>
    <li><code>notes</code> is optional and published. Name the differences and why they do not count.</li>
    <li>Without <code>--binary</code>, the ABS does not know the official binary's hash. List the SHA-256 of each binary you compared under <code>hashes:</code>, or nothing is published.</li>
    <li>When the script cannot reach a verdict and the app is not at fault (a failed download, a missing tool), it exits non-zero <strong>without</strong> writing the file. The ABS then tries again later instead of publishing a wrong verdict.</li>
    <li>Everything the script prints is recorded and published with the verification. Never print a token or other secret.</li>
  </ul>

  <h3>Publishing it</h3>
  <p><a href="#community-scripts">Send us the script</a>. Approved verifiers create a <a href="/new_verification/">new verification</a> for the binary they ran it on, choose "Upload new scripts" and attach the file. That needs a <a href="/nostr/">Nostr browser extension</a>.</p>
</section>

<section class="guide-section" id="developers">
  <h2>For developers</h2>

  <p>A script can only reproduce what the developer made reproducible:</p>
  <ul>
    <li>Publish the full source of every release, tagged with the version users see.</li>
    <li>Build releases in a container or Nix environment that is in the repository, and document the command.</li>
    <li>Commit your lockfiles and download nothing unpinned during the build.</li>
    <li>Keep timestamps, build paths and machine names out of the binary.</li>
  </ul>
  <p>Unsure whether your app reproduces? Ask us on <a href="https://discord.gg/yCNdcSJw9k" target="_blank" rel="noopener noreferrer">Discord</a>. A first script often shows which file differs and why.</p>
</section>

<section class="guide-section" id="iphone">
  <h2>iPhone apps</h2>

  <p>iPhone apps work the same way, with three differences:</p>

  <ul>
    <li><strong>Nobody registers the App Store file.</strong> It is tied to the Apple account that downloaded it. The ABS watches the App Store and downloads each new version itself.</li>
    <li><strong>The build runs on a Mac.</strong> The ABS sends the script to a GitHub-hosted Mac with the Xcode version Apple's copy was built with.</li>
    <li><strong>The ABS writes the result, not the script.</strong> The script only builds the unsigned app; the comparison is the same for every iPhone app.</li>
  </ul>

  <h3>How the comparison works</h3>
  <p>The App Store's code is encrypted, but its signature holds a hash of every page of the code before encryption, and the rebuild is checked against those. Every other file must match, apart from what Apple's signing adds. The App Store copy must also not be granted an entitlement (keychain groups, app groups, push, iCloud and so on) that the source does not declare.</p>
  <p>The comparison trusts Apple: the hashes come from Apple's signature, and the copy is the one the ABS downloaded. A match shows that the provider's app comes from the public source. It says nothing about what Apple delivers to somebody else.</p>

  <ul>
    <li><strong>Reproducible:</strong> only the App Store and code signing made a difference.</li>
    <li><strong>Not reproducible:</strong> anything else differs, or an entitlement is not declared in the source. The recording names the files and entitlements.</li>
    <li><strong>Failed to build:</strong> the script ended with an error.</li>
    <li><strong>Not published:</strong> a part could not be compared (for example an entitlements file was missing), or the build never ran (for example GitHub's Macs no longer have that Xcode version).</li>
  </ul>

  <h3>For iPhone developers</h3>
  <p>Xcode does not build the same app twice by default. On top of the <a href="#developers">points above</a>:</p>
  <ul>
    <li>Build releases with a released Xcode that GitHub's macOS runners offer.</li>
    <li>Pin what changes between machines: the build folder, path remapping for the compilers (Swift and, if used, Rust or C) and the compiler batch count.</li>
    <li>Keep each target's entitlements file in the repository, with exactly what the released app is granted.</li>
    <li>No symbolic links inside the app, and only plain file names (no line breaks or leading spaces).</li>
  </ul>
  <p>Gem Wallet's <a href="https://github.com/gemwalletcom/wallet/pull/2071" target="_blank" rel="noopener noreferrer">pull request</a> shows how this is done. Its build was the first to match the App Store.</p>

  <h3>The iPhone build script</h3>
  <p>The <a href="#requirements">file rules</a> above apply. The script runs on a fresh Mac, in an empty folder, with the right Xcode selected, without secrets and for at most 4 hours:</p>
  <pre><code>&lt;script&gt; --version &lt;version&gt; --build &lt;build number&gt; --output &lt;folder&gt;</code></pre>
  <ul>
    <li>It leaves exactly one unsigned <code>.app</code> folder in <code>&lt;folder&gt;</code>.</li>
    <li>Next to it, it leaves the entitlements file of each signed bundle, taken from the release's source (the target's <code>CODE_SIGN_ENTITLEMENTS</code>) and named after the bundle: <code>Wallet.app.entitlements</code>, <code>Widget.appex.entitlements</code>. Without them, nothing is published.</li>
    <li>It exits non-zero when the build fails, and writes no <code>COMPARISON_RESULTS.yaml</code>.</li>
  </ul>
  <p><a href="https://gitlab.com/walletscrutiny/walletScrutinyCom/-/blob/master/external/build_server/ios/examples/com.gemwallet.ios_build.sh" target="_blank" rel="noopener noreferrer">Gem Wallet's script</a> shows the shape.</p>

  <h3>Publishing it</h3>
  <ol class="guide-steps">
    <li>
      <h3>Try it first</h3>
      <p>Run the script on your own Mac. Download the current App Store version (for example with <a href="https://github.com/majd/ipatool" target="_blank" rel="noopener noreferrer">ipatool</a>) and compare the two with <code>compare.py --app-store</code> from Gem Wallet's pull request, the comparer the ABS uses.</p>
    </li>
    <li>
      <h3>Send it to us</h3>
      <p>Once it reproduces, <a href="#community-scripts">send us the script</a>. Approved verifiers publish a verification with platform <code>iphone</code> (iPhone in the form), the App Store bundle ID as app ID and the script attached. As hash, they use the SHA-256 of the main executable inside the App Store copy (not of the IPA, which carries the Apple account it was downloaded with).</p>
    </li>
  </ol>
  <p>The technical details are in the <a href="https://gitlab.com/walletscrutiny/walletScrutinyCom/-/blob/master/external/build_server/ios/README.md" target="_blank" rel="noopener noreferrer">iOS README</a> on GitLab.</p>
</section>

</div>
