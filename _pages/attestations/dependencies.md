---
layout: archive
title: "Reproduction status"
permalink: /dependencies/
---

<div class="reproduced__tabs" role="tablist" aria-label="Whose reproduction status">
  <button type="button" class="reproduced__tab" role="tab" id="reproduced-tab-wallets" aria-controls="reproduced-panel-wallets" aria-selected="true" data-reproduced-tab="wallets">Wallets</button>
  <button type="button" class="reproduced__tab" role="tab" id="reproduced-tab-dependencies" aria-controls="reproduced-panel-dependencies" aria-selected="false" tabindex="-1" data-reproduced-tab="dependencies">Dependencies</button>
</div>

<div id="reproduced-panel-wallets" role="tabpanel" aria-labelledby="reproduced-tab-wallets">
  <p class="reproduced__intro">
    Every product we reviewed, in the verdict groups of the homepage. For the ones whose source is available,
    what verifiers found when they rebuilt the newest version they tried: reproducible, not reproducible or failed to build.
    One verifier reproducing a version is enough to count it as reproducible. <a href="/reproduced/">Latest reproduced wallets</a>.
  </p>
  <script>window.WS_VERDICT_GROUPS = {{ site.data.verdictGroups | jsonify }};</script>
  <div id="allWallets" class="all-deps">
    <p class="reproduced__status">Loading…</p>
  </div>
</div>

<div id="reproduced-panel-dependencies" role="tabpanel" aria-labelledby="reproduced-tab-dependencies" hidden>
  <p class="reproduced__intro">
    Every package version that wallets ship and that WalletScrutiny's own rebuilder tried to rebuild from source
    in a sandbox, with the verdict we got. Find a package by name or version, or show only one status.
    Versions Google's OSS Rebuild already attests are not repeated. <a href="/reproduced/#dependencies">Latest rebuilds</a>.
  </p>
  <div id="allDependencies" class="all-deps">
    <p class="reproduced__status">Loading…</p>
  </div>
</div>

<style>
  {% include reproduced-tabs.css %}
  .all-deps__controls { display: flex; flex-wrap: wrap; gap: .6em; margin-bottom: .8em; }
  .all-deps__search, .all-deps__sort { font: inherit; color: inherit; background: transparent; border: 1px solid var(--neutral-5); border-radius: 8px; padding: .4em .7em; min-width: 0; }
  .all-deps__search { flex: 1 1 16em; }
  /* the open list is drawn on the browser's own background: keep the options readable in the dark theme */
  .all-deps__sort option { color: var(--text); background: var(--body); }
  .all-deps__statuses { display: flex; flex-wrap: wrap; gap: .4em; margin-bottom: .8em; }
  .all-deps__status { appearance: none; font: inherit; font-size: .85em; padding: .25em .8em; border: 1px solid var(--neutral-5); border-radius: 999px; background: none; color: inherit; cursor: pointer; }
  .all-deps__status:hover { border-color: var(--accent); }
  .all-deps__status[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: #fff; }
  .all-deps__status:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  /* the verification verdicts under the source-available group, set off from the groups */
  .all-deps__statuses[hidden] { display: none; }
  .all-deps__statuses--sub { margin-top: -.3em; padding-left: 1em; border-left: 2px solid var(--accent); }
  .all-deps__status-count { font-variant-numeric: tabular-nums; opacity: .75; }
  .all-deps__count { color: var(--neutral-3); font-size: .9em; margin: 0 0 .4em; }
  .all-deps__list { list-style: none; margin: 0; padding: 0; }
  .all-deps__row { display: grid; grid-template-columns: 1fr auto 7.5em; gap: .2em 1em; padding: .45em 0; border-bottom: 1px solid var(--neutral-5); align-items: baseline; }
  /* flex gaps only sit between items: a version or badge that wraps to the start of a line stays flush left */
  .all-deps__package { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: .5em; overflow-wrap: anywhere; }
  .all-deps__package .reproduced__version, .all-deps__package .reproduced__platform, .all-deps__package .reproduced__verdict { margin-left: 0; }
  .all-deps__package .reproduced__platform { color: var(--neutral-3); font-size: .85em; }
  .all-deps__package .reproduced__version { font-size: .85em; }
  .all-deps__used, .all-deps__date, .all-deps__note { color: var(--neutral-3); font-size: .9em; }
  .all-deps__date { text-align: right; }
  .all-deps__note { grid-column: 1 / -1; font-size: .8em; }
  .reproduced__status { color: var(--neutral-3); }
  /* the verifiers' pictures before their count; hovering one shows the profile card */
  .reproduced__avatar { display: inline-block; vertical-align: middle; margin-right: 3px; }
  .reproduced__avatar .profile-circle-container { display: block; }
  .reproduced__avatar .profile-circle { display: block; width: 22px; height: 22px; margin: 0; }
  .reproduced__avatar:last-of-type { margin-right: .3em; }
  {% include reproduced-verdicts.css %}
  @media (max-width: 600px) {
    /* both tabs with their counts fit the narrowest phones */
    .reproduced__tab { padding: .6em .55em; font-size: .85em; }
    .all-deps__row { grid-template-columns: 1fr auto; }
    .all-deps__used { grid-column: 1; }
  }
</style>
