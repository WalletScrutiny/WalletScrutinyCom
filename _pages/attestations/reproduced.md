---
layout: archive
title: "Reproduced"
permalink: /reproduced/
---

<div class="reproduced__tabs" role="tablist" aria-label="What was reproduced">
  <button type="button" class="reproduced__tab" role="tab" id="reproduced-tab-wallets" aria-controls="reproduced-panel-wallets" aria-selected="true" data-reproduced-tab="wallets">Wallets</button>
  <button type="button" class="reproduced__tab" role="tab" id="reproduced-tab-dependencies" aria-controls="reproduced-panel-dependencies" aria-selected="false" tabindex="-1" data-reproduced-tab="dependencies">Dependencies</button>
</div>

<div id="reproduced-panel-wallets" role="tabpanel" aria-labelledby="reproduced-tab-wallets">
  <p class="reproduced__intro">
    Wallet versions that verifiers rebuilt from source and found to match the published app,
    newest first. Each result is a signed verification on Nostr; the date is when the version was
    first reproduced. For iPhone apps, a match protects you from the wallet provider,
    <a href="/verifications/#iphone">not from Apple</a>. <a href="/verifications/">How verifications work</a>.
  </p>
  <div id="reproducedWallets" class="reproduced">
    <p class="reproduced__status">Loading…</p>
  </div>
</div>

<div id="reproduced-panel-dependencies" role="tabpanel" aria-labelledby="reproduced-tab-dependencies" hidden>
  <p class="reproduced__intro">
    Packages that wallets ship, which WalletScrutiny's own rebuilder tried to rebuild from source in a sandbox,
    newest first, each with the verdict we got: "Reproduced" means byte for byte identical to the file the registry serves.
    The date is when we tried. Versions Google's OSS Rebuild already attests are not repeated.
    <a href="/dependencies/#dependencies">See the status of every dependency</a>.
  </p>
  <div id="reproducedDependencies" class="reproduced">
    <p class="reproduced__status">Loading…</p>
  </div>
</div>

<style>
  {% include reproduced-tabs.css %}
  .reproduced__lead { font-weight: 600; }
  /* the versions per status, all time: small, with the page's own borders instead of the theme's light-gray ones (bright in dark mode) */
  .reproduced__verdicts { display: table; width: auto; margin: 0 auto 1.2em; font-size: .9em; border: 1px solid var(--neutral-5); }
  .reproduced__verdicts thead { background: var(--neutral-6); border-bottom: 1px solid var(--neutral-5); }
  .reproduced__verdicts th, .reproduced__verdicts td { padding: .35em .9em; border: 0; border-bottom: 1px solid var(--neutral-5); }
  .reproduced__verdicts tfoot th { border-bottom: 0; }
  .reproduced__verdicts .reproduced__count { text-align: right; font-variant-numeric: tabular-nums; }
  .reproduced__month { margin: 1.6em 0 .4em; font-size: 1.15em; }
  {% include reproduced-verdicts.css %}
  {% include reproduced-cards.css %}
</style>
