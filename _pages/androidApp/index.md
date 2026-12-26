---
layout: archive
title: "WalletScrutiny Android app"
permalink: /androidApp/
author_profile: false
# Same screenshots as the Zapstore listing (zapstore-assets/ in the app repo),
# resized to 720x1600 (images/androidApp/) and 180x400 (images/androidApp/thumbs/).
screenshots:
  - file: screenshot-1.webp
    alt: "Your wallets: the installed wallets with their verdicts, such as Reproducible or Not reproducible, and the number of verifiers"
    caption: "The wallets installed on your phone, each with the verdict for the exact version you run."
  - file: screenshot-2.webp
    alt: "Wallet details for ZEUS Wallet: the verifications for this version with their results, and the verdicts of every version"
    caption: "The verifications for the installed version, their results, and how older versions did."
  - file: screenshot-3.webp
    alt: "Settings: upload only over Wi-Fi, background monitoring, app language and share logs"
    caption: "Settings can be changed: uploads can be limited to Wi-Fi; monitoring can run in the background."
  - file: screenshot-4.webp
    alt: "Info and FAQ: what the app does, what reproducible means and how the check works"
    caption: "Info about what the app does, what reproducible means and how the check works."
  - file: screenshot-5.webp
    alt: "About: WalletScrutiny.com checks whether the wallet apps people actually run can be rebuilt from their public source code"
    caption: "Free software under the MIT licence."
# Our own check of a release, shown under the screenshots. After checking a newer release,
# replace the recording and all values below together.
build_recording:
  file: /assets/recordings/wsa-3.3.5-arm.cast
  title: "WalletScrutiny 3.3.5 (arm), build and comparison"
  version: "3.3.5"
  flavor: arm
  date: 2026-10-12
  sha256: 9ce952915059869429f4f09ae14a546e14d9eaf9e1d3bad55fc81ae8fc3da6cb
  commit: f64b64297a0cc1659a0d6ca512c0381cd603a8bb
  script: https://github.com/xrviv/bitcoinAppReproducibilityVerificationScripts/blob/main/test/android/wsa-v0.3.1_build.sh
---

{% assign ws_app_repo = "https://gitlab.com/walletscrutiny/walletscrutinyandroid" %}
{% assign first_shot = page.screenshots | first %}

<div class="info-landing-page guide-page android-app-page">

<div class="guide-hero">
  <p class="guide-lead">
    The app hashes the wallets installed on your phone and matches them against
    the verifications on this site, so you know whether the exact build you run
    was reproduced from its source code.
  </p>
  <p class="guide-lead">
    A verified version number is not enough: the file on your phone can differ
    from the one we tested. Builds nobody has checked yet are sent to our build
    server, so your update becomes a verification for everyone.
  </p>
</div>

<div class="guide-actions">
  <a href="https://zapstore.dev/apps/com.walletscrutiny.ng_app" class="btn btn-medium btn-success" target="_blank" rel="noopener noreferrer">{% include icon.html name="mobile-screen" %} Get it on Zapstore</a>
  <a href="{{ ws_app_repo }}/-/releases/permalink/latest" class="btn btn-medium btn-success" target="_blank" rel="noopener noreferrer">{% include icon.html name="gitlab" %} Download from GitLab</a>
  <a href="{{ ws_app_repo }}" class="btn btn-medium android-app-source" target="_blank" rel="noopener noreferrer">Source code</a>
</div>

<div class="android-app-showcase">
  <figure class="android-app-showcase-main">
    <img id="android-app-shot" src="{{ site.baseurl }}/images/androidApp/{{ first_shot.file }}" width="720" height="1600" alt="{{ first_shot.alt }}">
    <figcaption id="android-app-shot-caption">{{ first_shot.caption }}</figcaption>
  </figure>
  <div class="android-app-showcase-thumbs" aria-label="Screenshots of the app">
    {% for shot in page.screenshots %}
    <a class="android-app-thumb{% if forloop.first %} is-active{% endif %}" href="{{ site.baseurl }}/images/androidApp/{{ shot.file }}" data-alt="{{ shot.alt }}" data-caption="{{ shot.caption }}"{% if forloop.first %} aria-current="true"{% endif %}>
      <img src="{{ site.baseurl }}/images/androidApp/thumbs/{{ shot.file }}" width="180" height="400" alt="{{ shot.alt }}">
    </a>
    {% endfor %}
  </div>
</div>

{% assign rec = page.build_recording %}
<section class="android-app-check" aria-labelledby="android-app-check-title">
  <div class="android-app-check__intro">
    <h2 id="android-app-check-title">We check our own app too</h2>
    <p>
      We built version {{ rec.version }} from its public source code and compared
      the result with the APK we released. Apart from the release signature,
      which only we can make, they are the same.
    </p>
  </div>

  {% include build-recording.html %}
  <p class="android-app-check__note">Long pauses are shortened. The clock shows the real build time.</p>

  <dl class="android-app-check__facts">
    <div>
      <dt>Result</dt>
      <dd><span class="android-app-check__result">{% include icon.html name="circle-check" %} Reproducible</span></dd>
    </div>
    <div>
      <dt>Version</dt>
      <dd>{{ rec.version }} ({{ rec.flavor }})</dd>
    </div>
    <div>
      <dt>Checked on</dt>
      <dd>{{ rec.date | date: "%-d %B %Y" }}</dd>
    </div>
    <div>
      <dt>Source</dt>
      <dd><a href="{{ ws_app_repo }}/-/commit/{{ rec.commit }}" target="_blank" rel="noopener noreferrer"><code>{{ rec.commit | slice: 0, 12 }}</code></a></dd>
    </div>
    <div class="android-app-check__hash">
      <dt>SHA-256 of the released APK</dt>
      <dd><code>{{ rec.sha256 }}</code></dd>
    </div>
  </dl>

  <p class="android-app-check__own">
    We made both the app and this check, so you don't have to take our word for
    it: <a href="{{ rec.script }}" target="_blank" rel="noopener noreferrer">run the same script yourself</a>.
  </p>
</section>

</div>

<script>
  (function () {
    const shot = document.getElementById('android-app-shot');
    const caption = document.getElementById('android-app-shot-caption');
    const thumbs = Array.from(document.querySelectorAll('.android-app-thumb'));
    if (!shot || !caption || !thumbs.length) return;

    thumbs.forEach(thumb => {
      // Without JavaScript the thumbnail links open the full-size image.
      thumb.addEventListener('click', event => {
        event.preventDefault();
        shot.src = thumb.href;
        shot.alt = thumb.dataset.alt;
        caption.textContent = thumb.dataset.caption;
        thumbs.forEach(other => {
          const active = other === thumb;
          other.classList.toggle('is-active', active);
          if (active) other.setAttribute('aria-current', 'true');
          else other.removeAttribute('aria-current');
        });
      });
      // Start fetching the big image before the click so the swap is instant.
      thumb.addEventListener('pointerenter', () => { new Image().src = thumb.href; }, { once: true });
    });
  })();
</script>
