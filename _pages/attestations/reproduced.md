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
    Wallet versions that verifiers rebuilt from source and found identical to the published app,
    newest first. Each result is a signed verification on Nostr; the date is when the version was
    first reproduced. <a href="/verifications/">How verifications work</a>.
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
  /* a card per wallet or package version, in the look of the homepage's wallet tiles (.view-tiles .item, _custom.scss) */
  .reproduced__list { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr)); gap: 20px; }
  .reproduced__card { position: relative; display: flex; flex-wrap: wrap; align-items: center; align-content: space-between; gap: 12px; margin: 0; padding: 16px; background: var(--neutral-6); border-radius: 12px; box-shadow: 0 10px 30px -20px #000; transition: box-shadow 200ms ease; }
  .reproduced__icon { flex: none; width: 48px; height: 48px; border-radius: 10px; object-fit: contain; }
  .reproduced__what { flex: 1 1 0; min-width: 0; overflow-wrap: anywhere; }
  .reproduced__name { font-weight: 600; line-height: 1.3; }
  .reproduced__card a.reproduced__name { color: var(--text); text-decoration: none; }
  /* the whole card opens the name's page; the verifiers' pictures and the info icon stay above that link */
  a.reproduced__name::after { content: ""; position: absolute; inset: 0; border-radius: 12px; }
  a.reproduced__name:focus-visible { outline: none; }
  a.reproduced__name:focus-visible::after { outline: 2px solid var(--accent); }
  /* no transform here: it would misplace the info icon's tip, which is position: fixed inside the card */
  .reproduced__card:has(a.reproduced__name):hover { box-shadow: 0 0 0 1px var(--accent), 0 10px 30px -20px #000; }
  /* the profile card or tip opened from a card is drawn over the cards after this one */
  .reproduced__card:hover, .reproduced__card:focus-within { z-index: 2; }
  .reproduced__avatar, .reproduced__card .dp-products-info, .reproduced__card .reproduced__verdict { position: relative; z-index: 1; }
  .reproduced__details { font-size: .85em; }
  .reproduced__foot { flex: 1 0 100%; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: .2em 1em; padding-top: 10px; border-top: 1px solid var(--neutral-5); }
  .reproduced__date, .reproduced__who, .reproduced__platform { color: var(--neutral-3); font-size: .85em; }
  /* the verifiers' pictures before their count; hovering one shows the profile card */
  .reproduced__avatar { display: inline-block; vertical-align: middle; margin-right: 3px; }
  .reproduced__avatar .profile-circle-container { display: block; }
  .reproduced__avatar .profile-circle { display: block; width: 22px; height: 22px; margin: 0; }
  .reproduced__avatar:last-of-type { margin-right: .3em; }
  {% include reproduced-verdicts.css %}
  .reproduced__details .reproduced__version { margin-left: 0; }
</style>
