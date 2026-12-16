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
  </p>
  <div id="reproducedDependencies" class="reproduced">
    <p class="reproduced__status">Loading…</p>
  </div>
</div>

<style>
  /* Wallets / Dependencies: a switch with the shown category filled, the look of the dependencies panel's All / Direct switch */
  .reproduced__tabs { display: flex; width: fit-content; max-width: 100%; margin: 0 auto 1.8em; padding: 4px; gap: 4px; border: 1px solid var(--neutral-5); border-radius: 999px; background: var(--neutral-6); }
  .reproduced__tab { appearance: none; padding: .45em 1.5em; font: inherit; font-weight: 600; line-height: 1.3; background: none; border: 0; border-radius: 999px; color: var(--neutral-3); cursor: pointer; }
  .reproduced__tab:hover { color: inherit; }
  .reproduced__tab[aria-selected="true"] { background: var(--accent); color: #fff; cursor: default; }
  .reproduced__tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .reproduced__lead { font-weight: 600; }
  /* the versions per status, all time: small, with the page's own borders instead of the theme's light-gray ones (bright in dark mode) */
  .reproduced__verdicts { display: table; width: auto; margin: 0 auto 1.2em; font-size: .9em; border: 1px solid var(--neutral-5); }
  .reproduced__verdicts thead { background: var(--neutral-6); border-bottom: 1px solid var(--neutral-5); }
  .reproduced__verdicts th, .reproduced__verdicts td { padding: .35em .9em; border: 0; border-bottom: 1px solid var(--neutral-5); }
  .reproduced__verdicts tfoot th { border-bottom: 0; }
  .reproduced__verdicts .reproduced__count { text-align: right; font-variant-numeric: tabular-nums; }
  .reproduced__month { margin: 1.6em 0 .4em; font-size: 1.15em; }
  .reproduced__list { list-style: none; margin: 0; padding: 0; }
  .reproduced__row { display: grid; grid-template-columns: 7.5em 1fr auto; gap: .2em 1em; padding: .45em 0; border-bottom: 1px solid var(--neutral-5); align-items: baseline; }
  .reproduced__date, .reproduced__who, .reproduced__platform { color: var(--neutral-3); font-size: .9em; }
  /* the verifiers' pictures before their count; hovering one shows the profile card */
  .reproduced__avatar { display: inline-block; vertical-align: middle; margin-right: 3px; }
  .reproduced__avatar .profile-circle-container { display: block; }
  .reproduced__avatar .profile-circle { display: block; width: 22px; height: 22px; margin: 0; }
  .reproduced__avatar:last-of-type { margin-right: .3em; }
  .reproduced__version { font-variant-numeric: tabular-nums; opacity: .8; }
  /* clear gaps between name, version and tag, wider than the plain spaces in the text */
  .reproduced__version, .reproduced__platform { margin-left: .5em; }
  .reproduced__more { margin-top: 1em; }
  /* a row's verdict, the colors of the dependency panel's rebuild badges (.dp-rb in _dependencies-panel.scss) */
  .reproduced__verdict { display: inline-block; padding: 0 .6em; border: 1px solid var(--neutral-4); border-radius: 999px; font-size: .85em; line-height: 1.5; color: var(--neutral-3); cursor: help; }
  .reproduced__verdict--reproduced { border-color: #1e8449; color: #1e8449; background: rgba(30, 132, 73, .08); }
  .reproduced__verdict--almost { border-color: #1e8449; color: #1e8449; border-style: dashed; }
  .reproduced__verdict--not-reproducible { border-color: #c0392b; color: #c0392b; background: rgba(192, 57, 43, .08); }
  .reproduced__verdict--unknown-command { border-color: #7f8c8d; color: #616a6b; border-style: dashed; }
  body.dark .reproduced__verdict--reproduced, body.dark .reproduced__verdict--almost { color: #58d68d; border-color: #58d68d; }
  body.dark .reproduced__verdict--not-reproducible { color: #f1948a; border-color: #f1948a; }
  body.dark .reproduced__verdict--unknown-command { color: #b2babb; border-color: #b2babb; }
  @media (max-width: 600px) {
    .reproduced__row { grid-template-columns: 1fr; }
  }
</style>
