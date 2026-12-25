// The wallet page's "Dependencies" panel: what the source analysis
// (external/source_analysis) found in the release's lockfiles, drawn from the
// per-app file of its static export. Loaded on demand, one small file per
// wallet; the full dependency list is only fetched for the CSV download.
// Measurement only, not part of the verdict, and labelled so.
// A chunk of its own, fetched by source-analysis-export.mjs for a listing the
// export covers: nothing here may be imported by a module of the page bundle.

import * as nip19 from 'nostr-tools/nip19';
import { el } from './html-utils.mjs';
import { wsIcon } from './icon.mjs';
import {
  panelModel, appForListing, whereOf, whereLabel, WHERE_UNKNOWN_TIP, csvOf, notInAppText, sortingLabel, SEVERITY_ORDER, SEVERITY_LABEL,
} from './dependencies-panel-model.mjs';
import { TRIAGE_LABEL, JUSTIFICATION_LABEL, DELETION_KIND, triageStateOf, withStatement, mergeLiveTriage, triageForApp, evidenceUrl } from './dependency-triage.mjs';
import { dependencyTriageKind, mainRelayUrl, eventRelayUrls } from './nostr-constants.mjs';
import { fetchEvents } from './nostr-client.mjs';
import { openTriageDialog, browserNostr } from './dependencies-triage-form.mjs';
import { treeElement } from './dependencies-tree.mjs';
import { rebuildTile, rebuildsElement, rebuildIndex, withClaimUrls } from './dependencies-rebuilds.mjs';
import { tipTrigger, refreshTip } from './dependencies-epss-tip.mjs';
import { versionRiver, centerStone } from './build-verifications.mjs';
import { versionCore, compareVersionNames, splitVersionName, withoutSupersededPrereleases } from './build-verifications-model.mjs';
import { EXPORT_BASE, safeName } from './source-analysis-export.mjs';
import { walletOf, walletItem } from './used-by-wallets.mjs';

// The triage statements the site build saw and the trusted list
// (scripts/build-dependency-triage.mjs); the relay adds the trusted authors' newer ones.
export const TRIAGE_BASE = (typeof window !== 'undefined' && window.WS_DEPENDENCY_TRIAGE_BASE) || '/api/dependency-triage';
const TRIAGE_RELAY_WAIT_MS = 4000;
// The CSV download is hidden until a wallet developer asks for it (Luis,
// 2026-11-05); the code stays, set window.WS_DEPENDENCY_CSV = true to show it.
const SHOW_CSV = typeof window !== 'undefined' && window.WS_DEPENDENCY_CSV === true;

const OSV_URL = 'https://osv.dev/vulnerability/';
const NVD_URL = 'https://nvd.nist.gov/vuln/detail/';
const CVE_URL = 'https://www.cve.org/CVERecord?id=';

const dateOf = (s) => (s ? String(s).slice(0, 10) : null);

async function fetchJson(url, fetchImpl) {
  const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

// A file fetched once per page. The app file: the panel and the "Known
// vulnerabilities" step (own-vulnerabilities.mjs) read the same one. The
// app's rebuild details: one file for all its releases. A fetch that failed
// is not kept: whoever asks next asks again.
const fetched = new WeakMap(); // fetchImpl -> Map(url -> Promise)
function fetchOnce(url, fetchImpl) {
  if (typeof fetchImpl !== 'function') return fetchJson(url, fetchImpl);
  if (!fetched.has(fetchImpl)) fetched.set(fetchImpl, new Map());
  const byUrl = fetched.get(fetchImpl);
  if (!byUrl.has(url)) {
    const file = fetchJson(url, fetchImpl);
    byUrl.set(url, file);
    file.catch(() => byUrl.delete(url));
  }
  return byUrl.get(url);
}

// The app's export file, following one alias hop (results are stored under
// the first app id of a repository; the other ids get a stub pointing at it).
export async function loadApp(appId, { base = EXPORT_BASE, fetchImpl = globalThis.fetch } = {}) {
  const first = await fetchOnce(`${base}/apps/${safeName(appId)}.json`, fetchImpl);
  if (!first) return null;
  if (first.alias && first.appId && first.appId !== appId) {
    return fetchOnce(`${base}/apps/${safeName(first.appId)}.json`, fetchImpl);
  }
  return first;
}

// Of `ids`, the ones the app file names a file of `kind` for ('upstream',
// 'apk': its `extra`, export.mjs), so the page asks for no file that is not
// there. Every id when the app file comes from an export that did not name
// them yet.
function idsWith(app, kind, ids) {
  return app.extra ? ids.filter(id => app.extra[kind]?.includes(id)) : ids;
}

// statements.json (scripts/build-dependency-triage.mjs): every statement the
// site build saw, its deletion requests, the trusted authors and the listed
// maintainers; fetched once per base. Empty lists, and `failed`, when it
// cannot be read.
const triageCache = new Map();
export function loadTriage({ triageBase = TRIAGE_BASE, fetchImpl = globalThis.fetch } = {}) {
  if (!triageCache.has(triageBase)) {
    const failed = { trusted: [], maintainers: {}, statements: [], deletions: [], failed: true };
    triageCache.set(triageBase, fetchJson(`${triageBase}/statements.json`, fetchImpl).then(doc => (doc && typeof doc === 'object' ? {
      trusted: Array.isArray(doc.trusted) ? doc.trusted : [],
      maintainers: doc.maintainers && typeof doc.maintainers === 'object' ? doc.maintainers : {},
      statements: Array.isArray(doc.statements) ? doc.statements : [],
      deletions: Array.isArray(doc.deletions) ? doc.deletions : [],
    } : failed), () => failed));
  }
  return triageCache.get(triageBase);
}

// The trusted authors and listed maintainers, `{ trusted, maintainers }`: the
// statement dialog says whether the signer's statement settles rows.
export async function loadTrusted(opts = {}) {
  const { trusted, maintainers } = await loadTriage(opts);
  return { trusted, maintainers };
}

// Whose statements the page asks the relays for (issue 1002): the trusted
// authors and the listed maintainers from statements.json, the only ones
// whose statements settle a row. Everyone else's arrive with the site build.
export function triageAuthors({ trusted = [], maintainers = {} } = {}) {
  return [...new Set([...trusted, ...Object.values(maintainers).flat()])].filter(Boolean);
}

// What the relays have now from `authors` (triageAuthors): their statements
// and their deletion requests. The same relays the site build reads: the
// project relay does not accept the statement kind yet. After the first
// paint, so a slow relay only delays the repaint. [] when none answers in
// time, and without asking when there is nobody to ask for: statements.json
// did not load, so no statement could settle a row anyway, and some relays
// read an empty `authors` as no filter.
export async function liveTriageEvents({ authors = [] } = {}) {
  if (!authors.length) {
    console.warn('Dependencies panel: no trusted authors (statements.json not loaded); not asking the relays');
    return [];
  }
  try {
    const events = await fetchEvents([{ kinds: [dependencyTriageKind], authors }, { kinds: [DELETION_KIND], '#k': [String(dependencyTriageKind)], authors }], { relayUrls: [...new Set([mainRelayUrl, ...eventRelayUrls])], maxWait: TRIAGE_RELAY_WAIT_MS });
    return [...events];
  } catch (error) {
    console.warn('Dependencies panel: relay not reachable for triage statements', error);
    return [];
  }
}

// The released APK's check (apk/<appId>.json), or null.
export async function loadApk(appIds, { base = EXPORT_BASE, fetchImpl = globalThis.fetch } = {}) {
  for (const id of [...new Set(appIds.filter(Boolean))]) {
    try {
      const doc = await fetchJson(`${base}/apk/${safeName(id)}.json`, fetchImpl);
      if (doc) return doc;
    } catch {
      return null;
    }
  }
  return null;
}

// The wallet's harvested ignore-file entries (upstream/<appId>.json, from the
// source-analysis export), or null; the same id order as loadTriage.
export async function loadUpstream(appIds, { base = EXPORT_BASE, fetchImpl = globalThis.fetch } = {}) {
  for (const id of [...new Set(appIds.filter(Boolean))]) {
    try {
      const doc = await fetchJson(`${base}/upstream/${safeName(id)}.json`, fetchImpl);
      if (doc) return doc;
    } catch {
      return null; // hints are optional; the panel paints without them
    }
  }
  return null;
}

// Public per-CVE signals of every wallet (signals.json, external/source_analysis/signals.mjs),
// or null when the export has none. Only for an app file without `signals`:
// from an older export, or from one written while there was no signals.json.
export async function loadSignals({ base = EXPORT_BASE, fetchImpl = globalThis.fetch } = {}) {
  try {
    return await fetchJson(`${base}/signals.json`, fetchImpl);
  } catch (error) {
    console.warn('Dependencies panel: signals not reachable', error);
    return null;
  }
}

function severityPill(severity) {
  return el('span', { className: `dp-sev dp-sev--${SEVERITY_ORDER.includes(severity) ? severity : 'unknown'}` }, SEVERITY_LABEL[severity] || severity);
}

// The severity pill, with what the world knows about the advisory itself
// under it: "exploited in the wild" when CISA lists it, and when it became
// public. Says nothing about this wallet. EPSS stays out: next to a wallet a
// global probability reads as our score for it (Luis Miguel, 2026-11-24); it
// only sorts the rows and goes into the CSV.
// With a label (desktop, under the advisory link) it sits before the pill.
export function severityCell(a, { label = null } = {}) {
  const pill = severityPill(a.severity);
  const bits = [label ? el('span', { className: 'dp-sev-head' }, label, pill) : pill];
  if (a.exploited) bits.push(el('span', { className: 'dp-kev', title: `On CISA's Known Exploited Vulnerabilities list${a.exploited.added ? ` since ${a.exploited.added}` : ''}` }, 'exploited in the wild'));
  if (a.published) bits.push(el('span', { className: 'dp-published', title: 'When the advisory became public (OSV.dev, or NVD when that was earlier)' }, `public since ${a.published}`));
  return el('div', { className: 'dp-sev-cell' }, bits);
}

// "via @babel/core, @babel/helpers" or "imported by the wallet" under the
// package name: the direct users, which is what a triage statement is keyed
// by. A direct build row is a "build tool of the wallet", not imported by it.
// Nothing when the files do not record the graph.
const VIA_SHOWN = 3;
export function viaLine(a) {
  const parts = [];
  let title = null;
  if (a.direct) parts.push(whereOf(a) === 'build' ? 'build tool of the wallet' : 'imported by the wallet');
  if (Array.isArray(a.dependants) && a.dependants.length) {
    const d = a.dependants;
    const shown = d.slice(0, VIA_SHOWN).join(', ');
    parts.push(d.length > VIA_SHOWN ? `via ${shown} and ${d.length - VIA_SHOWN} more` : `via ${shown}`);
    if (d.length > VIA_SHOWN) title = `via ${d.join(', ')}`;
  }
  if (!parts.length) return null;
  return el('div', { className: 'dp-via', ...(title ? { title } : {}) }, parts.join(' · '));
}

// "macOS Intel build only" under the package name: every file this version
// comes from carries that label in the repository's rules file (issue 1027).
export function labelLine(a) {
  return Array.isArray(a.labels) && a.labels.length ? el('div', { className: 'dp-label' }, a.labels.join(' · ')) : null;
}

// "Listed by NVD only" or "Listed by OSV.dev · NVD · vendor" under the advisory
// id: which sources listed it, "vendor" being the CVE record of the library's
// own maintainers. Only native libraries are asked of NVD and the vendor, so
// other rows show it only when one of those is among them; rows stored before
// the field show nothing.
const LISTED_BY_TIP = 'The sources that list this advisory. OSV.dev copies many C library entries from NVD, so those two names are not two independent checks. "vendor" is the CVE record the library\'s own maintainers published.';
const LISTERS = ['osv', 'nvd', 'vendor'];
export function listedByLine(a) {
  const by = Array.isArray(a.listedBy) ? a.listedBy : [];
  if (!by.includes('nvd') && !by.includes('vendor') && !(by.includes('osv') && ['native', 'p4a'].includes(a.ecosystem))) return null;
  const cve = [a.id, ...(a.aliases || [])].find(id => /^CVE-/.test(id));
  const link = (label, url) => (url ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, label) : label);
  const links = {
    osv: link('OSV.dev', `${OSV_URL}${encodeURIComponent(a.id)}`),
    nvd: link('NVD', cve ? `${NVD_URL}${encodeURIComponent(cve)}` : null),
    vendor: link('vendor', cve ? `${CVE_URL}${encodeURIComponent(cve)}` : null),
  };
  const shown = LISTERS.filter(l => by.includes(l)).map(l => links[l]);
  const parts = shown.length === 1 ? [shown[0], ' only'] : shown.flatMap((x, i) => (i ? [' · ', x] : [x]));
  return el('div', { className: 'dp-listed-by', title: LISTED_BY_TIP }, 'Listed by ', ...parts);
}

// A commit's and a tag's page in an upstream repository (plugins/osv.mjs
// NATIVE_UPSTREAM), or null for a host with no page we know the shape of.
export function upstreamUrl(repo, { commit = null, tag = null } = {}) {
  const r = String(repo || '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(r)) return commit ? `${r}/commit/${commit}` : `${r}/releases/tag/${encodeURIComponent(tag)}`;
  const savannah = r.match(/^https:\/\/git\.savannah\.gnu\.org\/git\/([^/]+)$/);
  if (savannah) return `https://git.savannah.gnu.org/cgit/${savannah[1]}.git/${commit ? `commit/?id=${commit}` : `tag/?h=${encodeURIComponent(tag)}`}`;
  return null;
}

// An advisory's page: OSV.dev's, or the CVE record for one that only the
// library's vendor lists, since OSV.dev has no page for most of those.
function advisoryPage(a) {
  const by = Array.isArray(a.listedBy) ? a.listedBy : [];
  const cve = [a.id, ...(a.aliases || [])].find(id => /^CVE-/.test(id));
  return cve && by.length === 1 && by[0] === 'vendor'
    ? { url: `${CVE_URL}${encodeURIComponent(cve)}`, site: 'cve.org' }
    : { url: `${OSV_URL}${encodeURIComponent(a.id)}`, site: 'OSV.dev' };
}

const outLink = (label, url, className = null) => (url ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', ...(className ? { className } : {}) }, label) : label);
const commitLink = (repo, commit) => outLink(String(commit).slice(0, 10), upstreamUrl(repo, { commit }), 'dp-commit');
const tagLink = (repo, tag, label = tag) => outLink(label, upstreamUrl(repo, { tag }));

// "Fixed in 3.11.17", "git a1b2c3d4e5" under the version: the first release on
// the shipped line whose upstream tag has the fixing commit, which NVD's
// "< 3.13.13" does not say (issue 1016). Nothing when git added no version.
export function gitFixLine(a) {
  const g = Array.isArray(a.fixedFromGit) ? a.fixedFromGit[0] : null;
  if (!g?.version) return null;
  const others = (a.fixed || []).filter(v => v !== g.version);
  const title = `Read from the upstream git repository: the fixing commit ${g.commit} is in its tag ${g.tag}, the first release on this line with the fix.` +
    (others.length ? ` The databases name ${others.join(', ')}.` : '');
  // two short lines under the package name, like "Already fixed in master"
  return el('div', { className: 'dp-git-fix', title }, el('div', {}, 'Fixed in ', tagLink(g.repo, g.tag, g.version)), el('div', {}, 'git ', commitLink(g.repo, g.commit)));
}

// Under the advisories: each advisory left out because the release's own
// upstream tag already has the fixing commit, with that commit and tag, so
// the page says what was removed and why instead of only fewer rows (issue 1016).
export function backportedNote(model) {
  const rows = model.backported || [];
  if (!rows.length) return null;
  const items = rows.map(b => {
    const cve = [b.id, ...(b.aliases || [])].find(id => /^CVE-/.test(id));
    const osv = `${OSV_URL}${encodeURIComponent(b.id)}`;
    const nvd = cve ? `${NVD_URL}${encodeURIComponent(cve)}` : null;
    const listedBy = (b.listedBy || []).map(l => (l === 'nvd' ? outLink('NVD', nvd)
      : l === 'vendor' ? outLink('the vendor', cve ? `${CVE_URL}${encodeURIComponent(cve)}` : null) : outLink('OSV.dev', osv)));
    return el('li', {},
      el('b', {}, `${b.package} ${b.version}`), ': ', outLink(b.id, advisoryPage(b).url),
      cve && cve !== b.id ? [' (', outLink(cve, nvd), ')'] : null,
      listedBy.length ? [', listed by ', listedBy.flatMap((x, i) => (i ? [' and ', x] : [x]))] : (cve === b.id ? [' (', outLink('NVD', nvd), ')'] : null),
      '; fix ', commitLink(b.repo, b.commit), ' is in ', tagLink(b.repo, b.tag));
  });
  return el('div', { className: 'dp-backported' },
    el('p', {}, el('b', {}, `${rows.length === 1 ? '1 advisory' : `${rows.length} advisories`} left out: the fix is already in this release. `),
      'A database lists ', rows.length === 1 ? 'it' : 'them', ' for this version, but the commit that fixes ', rows.length === 1 ? 'it' : 'each',
      ' is in the release\'s own tag of the upstream repository, a fix backported to this release line.'),
    el('ul', {}, items));
}

// "github.com/o/r" under the package name: where the source lives, or nothing
// when the registry names no repository (never a guess).
export function repoLine(a) {
  if (typeof a.repo !== 'string' || !/^https:\/\//.test(a.repo)) return null;
  const label = a.repo.replace(/^https:\/\//, '');
  return el('div', { className: 'dp-repo' }, el('a', { href: a.repo, rel: 'noopener', target: '_blank', title: `Source repository of ${a.package}` }, label));
}

// The package name, linking its source repository when one is known. On
// phones that replaces the repository line under the name.
function packageName(a) {
  const name = breakableName(a.package);
  if (typeof a.repo !== 'string' || !/^https:\/\//.test(a.repo)) return name;
  return [el('a', { className: 'dp-pkg-link', href: a.repo, rel: 'noopener', target: '_blank', title: `Source repository of ${a.package}` }, ...name)];
}

// A package name with break opportunities after ':' and '/' (gradle
// group:artifact, npm @scope/name), so a long coordinate wraps at its joints.
function breakableName(name) {
  const out = [];
  String(name || '').split(/(?<=[:/])/).forEach((piece, i) => { if (i) out.push(el('wbr')); out.push(piece); });
  return out;
}

function tile(value, label, { tone = '', sub = null, extra = null } = {}) {
  return el('div', { className: `dp-tile${tone ? ` dp-tile--${tone}` : ''}` },
    el('div', { className: 'dp-tile__value' }, value == null ? '–' : typeof value === 'object' ? value : String(value)),
    el('div', { className: 'dp-tile__label' }, label),
    [sub].flat().some(Boolean) ? el('div', { className: 'dp-tile__sub' }, sub) : null,
    extra,
  );
}

// "0 known malware": hidden on phones, where it only takes a row.
function malwareFreeTile(count) {
  const t = tile(count, 'known malware', { tone: 'good' });
  if (count === 0) t.classList.add('dp-tile--phone-hidden');
  return t;
}

// The y axis around the counts, a little wider than their range, so a rise or
// a drop shows instead of a flat line far above zero: round ends, about four
// steps of 1, 2 or 5 times a power of ten, never below zero.
export function historyScale(min, max) {
  const span = max - min || max * 0.1 || 1;
  const lo = min - span * 0.15;
  const hi = max + span * 0.15;
  const raw = (hi - lo) / 4;
  const pow = 10 ** Math.max(0, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map(m => m * pow).find(v => v >= raw);
  return { bottom: Math.max(0, Math.floor(lo / step) * step), top: Math.ceil(hi / step) * step, step };
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}) => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
};

const fmt = (v) => v.toLocaleString('en-US');
export const historyPointText = (p, key = 'total') => (key === 'direct'
  ? `${p.ref}: ${fmt(p.direct)} direct dependencies (${fmt(p.total)} in all)`
  : `${p.ref}: ${fmt(p.total)} dependencies${p.direct != null ? ` (${fmt(p.direct)} direct)` : ''}`);

const HISTORY_SERIES = [['total', 'All'], ['direct', 'Direct']];

// The count of every analysed release as a line, oldest left, with tabs for
// all dependencies or only the direct ones. Hovering (or the arrow keys) shows
// one release's version and count; the release the panel shows has its own
// colour and a "Currently selected" label. Positions are percentages, so the
// chart follows the tile's width; the line is the only SVG.
export function historyChart(history) {
  if (!history || history.length < 2) return null;
  const series = HISTORY_SERIES.map(([key, name]) => ({ key, name, points: history.filter(p => p[key] != null) }))
    .filter(sr => sr.points.length >= 2);
  const slot = el('div', { className: 'dp-history__slot' });
  const tabs = series.map((sr, i) => {
    const tab = el('button', { type: 'button', className: 'dp-history__tab', role: 'tab', 'aria-selected': String(i === 0), tabindex: i === 0 ? '0' : '-1' }, sr.name);
    tab.addEventListener('click', () => select(i));
    tab.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const j = (i + 1) % tabs.length;
      select(j); tabs[j].focus(); e.preventDefault();
    });
    return tab;
  });
  const chart = el('div', { className: 'dp-history' },
    el('div', { className: 'dp-history__head' },
      el('span', { className: 'dp-history__title' }, 'Dependencies per version'),
      tabs.length > 1 ? el('span', { className: 'dp-history__tabs', role: 'tablist', 'aria-label': 'Which dependencies' }, tabs) : null,
    ),
    slot,
  );
  let plot = null;
  function select(i) {
    tabs.forEach((t, j) => { t.setAttribute('aria-selected', String(i === j)); t.tabIndex = i === j ? 0 : -1; });
    plot = historyPlot(series[i].points, series[i].key, chart);
    slot.replaceChildren(plot);
    plot.placeLabel();
  }
  select(0);
  // the label needs the laid-out width, which the chart only has once it is on the page
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => plot.placeLabel()).observe(chart);
  return chart;
}

function historyPlot(history, key, chart) {
  const n = history.length;
  const totals = history.map(p => p[key]);
  const { bottom, top, step } = historyScale(Math.min(...totals), Math.max(...totals));
  const xOf = (i) => (i / (n - 1)) * 100;
  const yOf = (v) => 100 - ((v - bottom) / (top - bottom)) * 100;

  const svg = svgEl('svg', { class: 'dp-history__lines', viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  const yLabels = [];
  for (let v = bottom; v <= top; v += step) {
    svg.appendChild(svgEl('line', { x1: 0, x2: 100, y1: yOf(v), y2: yOf(v), class: 'dp-history__grid', 'vector-effect': 'non-scaling-stroke' }));
    yLabels.push(el('span', { className: 'dp-history__ylabel', style: { top: `${yOf(v)}%` } }, v.toLocaleString('en-US')));
  }
  svg.appendChild(svgEl('polyline', {
    points: history.map((p, i) => `${xOf(i)},${yOf(p[key])}`).join(' '),
    class: 'dp-history__line', 'vector-effect': 'non-scaling-stroke',
  }));
  const dots = history.map((p, i) => el('span', {
    className: `dp-history__dot${p.current ? ' dp-history__dot--current' : ''}`,
    style: { left: `${xOf(i)}%`, top: `${yOf(p[key])}%` },
  }));
  // the release the panel shows, named next to its dot: below it when the dot is near the top
  const at = history.findIndex(p => p.current);
  const currentLabel = at < 0 ? null : el('span', {
    className: 'dp-history__current',
    style: { left: `${xOf(at)}%`, top: `${yOf(history[at][key])}%` },
    dataset: { side: yOf(history[at][key]) < 40 ? 'below' : 'above' },
  }, 'Currently', el('br'), 'selected');
  // centred on its dot, and only pushed sideways as far as it takes to stay inside the plot
  const placeLabel = () => {
    if (!currentLabel) return;
    const pw = plot.clientWidth;
    const lw = currentLabel.offsetWidth;
    if (!pw || !lw) return;
    const x = (xOf(at) / 100) * pw;
    currentLabel.style.left = `${Math.max(-6, Math.min(x - lw / 2, pw - lw + 6))}px`;
    currentLabel.classList.add('dp-history__current--placed');
  };
  const cross = el('span', { className: 'dp-history__cross', hidden: true });
  const tip = el('span', { className: 'dp-history__tip', role: 'status', hidden: true });

  const first = history[0];
  const last = history[n - 1];
  const plot = el('div', {
    className: 'dp-history__plot',
    tabindex: '0',
    'aria-label': `${key === 'direct' ? 'Direct dependencies' : 'Dependencies'} per version, ${n} versions, from ${first[key]} in ${first.ref} to ${last[key]} in ${last.ref}. Use the arrow keys to read each version.`,
  }, svg, cross, dots, currentLabel, tip);

  let shown = -1;
  const show = (i) => {
    if (i === shown) return;
    if (shown >= 0) dots[shown].classList.remove('dp-history__dot--hover');
    shown = i;
    if (i < 0) { cross.hidden = true; tip.hidden = true; return; }
    const x = xOf(i);
    dots[i].classList.add('dp-history__dot--hover');
    cross.hidden = false;
    cross.style.left = `${x}%`;
    tip.hidden = false;
    tip.textContent = historyPointText(history[i], key);
    // centred on the point but kept inside the chart, over the axis labels if need be
    const p = plot.getBoundingClientRect();
    const c = chart.getBoundingClientRect();
    const tw = tip.offsetWidth;
    tip.style.left = `${Math.max(Math.min((x / 100) * p.width - tw / 2, c.right - p.left - tw), c.left - p.left)}px`;
  };
  const indexAt = (clientX) => {
    const r = plot.getBoundingClientRect();
    if (!r.width) return -1;
    return Math.max(0, Math.min(n - 1, Math.round(((clientX - r.left) / r.width) * (n - 1))));
  };
  plot.addEventListener('pointermove', (e) => show(indexAt(e.clientX)));
  plot.addEventListener('pointerdown', (e) => show(indexAt(e.clientX)));
  plot.addEventListener('pointerleave', () => { if (document.activeElement !== plot) show(-1); });
  plot.addEventListener('focus', () => show(shown >= 0 ? shown : (at >= 0 ? at : n - 1)));
  plot.addEventListener('blur', () => show(-1));
  plot.addEventListener('keydown', (e) => {
    const next = e.key === 'ArrowLeft' ? shown - 1 : e.key === 'ArrowRight' ? shown + 1
      : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null;
    if (next == null) return;
    e.preventDefault();
    show(Math.max(0, Math.min(n - 1, next)));
  });

  const body = el('div', { className: 'dp-history__body' },
    el('div', { className: 'dp-history__yaxis', 'aria-hidden': 'true' }, yLabels),
    plot,
    el('div', { className: 'dp-history__xaxis', 'aria-hidden': 'true' }, el('span', {}, first.ref), el('span', {}, last.ref)),
  );
  body.placeLabel = placeLabel;
  return body;
}

// One line per severity, "50 critical · 40 cleared": cleared counts the
// rows settled as fixed or not affected; everything else (undecided, under
// investigation, affected) is still potentially affected.
export function severityTally(model, rows = model.advisories || [], { explain = false } = {}) {
  const total = {};
  const cleared = {};
  for (const a of rows) {
    const sev = SEVERITY_ORDER.includes(a.severity) ? a.severity : 'unknown';
    if (sev === 'malicious') continue;
    total[sev] = (total[sev] || 0) + 1;
    const state = triageStateOf(a);
    if (state === 'not_affected' || state === 'fixed') cleared[sev] = (cleared[sev] || 0) + 1;
  }
  const out = SEVERITY_ORDER.filter(s => total[s] > 0).map(s => ({ severity: s, total: total[s], cleared: cleared[s] || 0 }));
  const worstOpen = out.find(r => r.total > r.cleared)?.severity || null;
  // Only the first line explains "cleared"; the others mean the same.
  const lines = out.map((r, i) => el('div', { className: 'dp-tally' },
    el('span', { className: `dp-tally__count dp-tally__count--${r.severity}` }, `${r.total} ${SEVERITY_LABEL[r.severity].toLowerCase()}`),
    ` · ${r.cleared || 'none'} `, explain && i === 0 ? tipTrigger('cleared', clearedTip) : 'cleared'));
  return { lines: lines.length ? lines : null, worstOpen };
}

// The ecosystem only appears when the release mixes several (npm next to
// gradle next to pip); a wallet with one ecosystem would repeat it on every row.
// The version sits on the name's line, with what it says about the fix under
// it. On phones an icon linking the advisory joins them, the name links the
// source repository, and a cell left with nothing else in it is hidden (dp-m-hide).
// On desktop the severity sits under the advisory link; phones keep its own cell.
function advisoryRow(a, { mixedEcosystems = false, onJudge = null, freshId = null, defaultBranch = null, showWhere = true, usedByOptions = {} } = {}) {
  const where = whereOf(a);
  const fresh = Boolean(freshId) && statementsOf(a).some(s => s.id === freshId);
  const { url: osvUrl, site } = advisoryPage(a);
  const versionLines = [gitFixLine(a), fixedInMasterLine(a, defaultBranch)].filter(Boolean);
  const listedBy = listedByLine(a);
  return el('tr', { className: fresh ? 'dp-row--fresh' : null, dataset: { advisory: a.id, package: a.package } },
    el('td', { className: 'dp-td-package', dataset: { label: 'Package' } }, ...packageName(a),
      el('span', { className: 'dp-pkg-version' }, a.version),
      mixedEcosystems && a.ecosystem ? el('span', { className: 'dp-eco' }, a.ecosystem) : null,
      el('a', { className: 'dp-m-only dp-adv-icon', href: osvUrl, target: '_blank', rel: 'noopener noreferrer', title: a.summary ? `${a.id}: ${a.summary}` : a.id, 'aria-label': `${a.id} on ${site}`, html: wsIcon('bug-external') }),
      ...versionLines, repoLine(a), viaLine(a), labelLine(a)),
    el('td', { className: `dp-td-advisory${listedBy ? '' : ' dp-m-hide'}`, dataset: { label: 'Advisory' } }, el('a', { className: 'dp-d-only', href: osvUrl, target: '_blank', rel: 'noopener noreferrer', title: a.summary || '' }, a.id),
      el('div', { className: 'dp-d-only dp-adv-sev' }, severityCell(a, { label: tipTrigger('Severity', HEADER_TIPS.Severity) })), listedBy),
    el('td', { className: 'dp-td-severity dp-m-only-cell', dataset: { label: 'Severity' } }, severityCell(a)),
    showWhere ? el('td', { className: 'dp-td-where', dataset: { label: 'Where?' } }, el('span', { className: `dp-where dp-where--${where}`, title: where === 'unknown' ? WHERE_UNKNOWN_TIP : null }, whereLabel(a)), inApkLine(a)) : null,
    el('td', { className: 'dp-td-products', dataset: { label: 'Also used by' } }, usedBy(a, usedByOptions)),
    el('td', { className: `dp-td-decision${undecidedOnly(a) ? (onJudge ? ' dp-m-nolabel' : ' dp-m-hide') : ''}`, dataset: { label: 'Decision' } }, decisionCell(a, { onJudge, freshId })),
  );
}

// A row nobody has said anything about: its decision cell would only say "Not assessed".
function undecidedOnly(a) {
  const t = a.triage || {};
  return !a.decision && !t.covered?.length && !t.partial?.length && !t.stale?.length && !t.others?.length && !a.upstream?.length;
}

// Under the version: the advisory no longer matches the default branch's
// latest analysis, because the package is gone there or only at other versions.
export function fixedInMasterLine(a, defaultBranch = null) {
  const x = a.inDefaultBranch;
  if (!x || !['removed', 'updated'].includes(x.status)) return null;
  const at = defaultBranch?.commit ? ` at ${defaultBranch.commit.slice(0, 7)}${defaultBranch.analysedAt ? `, checked ${String(defaultBranch.analysedAt).slice(0, 10)}` : ''}` : '';
  const how = x.status === 'removed'
    ? `the package is not in any file read there`
    : `the package is there only at ${x.versions?.length ? x.versions.join(', ') : 'other versions'}, which this advisory does not list`;
  return el('div', { className: 'dp-master', title: `Already fixed in master (the default branch${at}): ${how}. Not in a release yet, unless a newer version here shows it gone.` }, 'Already fixed in master');
}

// Under "Where?": what the released APK says about the package, when it was checked.
const IN_APK_LABEL = {
  present: 'in the APK',
  absent: 'not in the APK',
  'cant-tell': 'APK: can\'t tell',
  'not-fetched': 'APK: not checked',
};
function inApkLine(a) {
  const x = a.inApk;
  if (!x) return null;
  const text = x.status === 'other-version-shipped' || (x.shipped && x.status === 'present')
    ? `APK has ${x.shipped || 'another version'}`
    : IN_APK_LABEL[x.status];
  if (!text) return null;
  return el('div', { className: `dp-inapk dp-inapk--${x.status}`, title: 'From the released APK: whether this package\'s code is in it (class names, native libraries, META-INF version files)' }, text);
}

// Every statement a row's decision rests on or has collected so far, what
// others say included.
function statementsOf(a) {
  return [...(a.decision?.basis || []), ...(a.triage?.partial || []), ...(a.triage?.stale || []), ...(a.triage?.others || [])].map(b => b.statement);
}

// "via npm:@babel/core" / "this wallet" / "the package": what a statement's need reads as.
function needLabel(need) {
  if (need.startsWith('via:')) return `via ${need.slice(4).replace(/^[a-z]+:/, '')}`;
  if (need.startsWith('app:')) return 'this wallet';
  return 'the package';
}

const AVATAR_PLACEHOLDER = '/images/profile-placeholder.svg';

// A signer as a link to their Nostr profile on njump.me: picture and name
// once nameSigners() has their profile, a placeholder and a short npub until
// then (and for a signer without one).
export function signerLink(pubkey) {
  let npub = null;
  try {
    npub = nip19.npubEncode(pubkey);
  } catch {
    return el('span', { className: 'dp-signer' }, `${String(pubkey).slice(0, 8)}…`);
  }
  return el('a', { className: 'dp-signer', href: `https://njump.me/${npub}`, target: '_blank', rel: 'noopener noreferrer', title: 'Nostr profile', 'data-pubkey': pubkey },
    el('img', { className: 'dp-signer__pic', referrerpolicy: 'no-referrer', src: AVATAR_PLACEHOLDER, alt: '', width: 16, height: 16, loading: 'lazy' }),
    el('span', { className: 'dp-signer__name' }, `${npub.slice(0, 10)}…${npub.slice(-4)}`));
}

// Profile names for every signer link under `root`, from kind-0 events
// (nostr-profile.mjs, loaded on first use). A signer without a profile keeps
// the short npub; a failure leaves them all as they are.
export async function nameSigners(root, getProfiles = defaultProfiles) {
  const links = [...root.querySelectorAll('a.dp-signer[data-pubkey]')];
  if (!links.length || !getProfiles) return;
  let profiles;
  try {
    profiles = await getProfiles([...new Set(links.map(a => a.dataset.pubkey))]);
  } catch (error) {
    console.debug('Dependencies panel: signer profiles not loaded', error);
    return;
  }
  for (const a of links) {
    const p = profiles?.get(a.dataset.pubkey);
    const name = p && String(p.name || p.displayName || p.display_name || '').trim();
    const picture = p && String(p.image || p.picture || '').trim();
    if (name) {
      a.querySelector('.dp-signer__name').textContent = name;
      a.title = `${name}'s profile`;
    }
    const img = a.querySelector('.dp-signer__pic');
    if (picture && /^https:\/\//.test(picture) && img) {
      img.addEventListener('error', () => { img.src = AVATAR_PLACEHOLDER; }, { once: true });
      img.src = picture;
    }
  }
}

async function defaultProfiles(pubkeys) {
  if (typeof indexedDB === 'undefined') return new Map();
  const { getNostrProfiles } = await import('./nostr-profile.mjs');
  return getNostrProfiles(pubkeys);
}

// Whose statements settle rows on this site (the trusted list), each linked
// to their profile, so a reader can see who answers for the decisions.
function trustedLine(trusted) {
  if (!trusted?.length) return null;
  const links = [];
  trusted.forEach((pk, i) => { if (i) links.push(', '); links.push(signerLink(pk)); });
  return el('p', { className: 'dp-trusted' }, 'Decisions here count only from: ', ...links, '. Statements by anyone else are listed under "What others say".');
}

// One statement as a line: who it is about, what it says (linked to its
// evidence when the author gave some), who signed. The one just published
// from this page is marked. `onEdit(statement)` adds an "Edit" button.
function statementLine({ need, statement: s, label = null }, { freshId = null, onEdit = null, adopt = false } = {}) {
  let editButton = null;
  if (onEdit) {
    editButton = adopt
      ? el('button', { type: 'button', className: 'dp-edit', title: 'Start this wallet\'s statement from it: you check it against this wallet and sign it as yours' }, 'Adopt')
      : el('button', { type: 'button', className: 'dp-edit', title: 'Change this statement (yours), or start yours from it' }, 'Edit');
    editButton.addEventListener('click', () => onEdit(s));
  }
  const why = JUSTIFICATION_LABEL[s.justification] || s.content || TRIAGE_LABEL[s.status];
  return el('div', { className: `dp-decision__why${s.id === freshId ? ' dp-decision__why--fresh' : ''}`, title: s.content || '' },
    el('span', { className: 'dp-decision__need' }, `${label || needLabel(need)}: `),
    s.evidence ? el('a', { href: s.evidence, target: '_blank', rel: 'noopener noreferrer' }, why) : why,
    el('span', { className: 'dp-decision__who' }, ` (${TRIAGE_LABEL[s.status]}, `, signerLink(s.pubkey), ')'),
    s.id === freshId ? el('span', { className: 'dp-decision__fresh' }, ' just published') : null,
    editButton ? ' ' : null,
    editButton,
  );
}

// Where a statement that does not settle this row comes from
// (statementScope in dependency-triage.mjs), as the start of its line.
function otherScopeLabel({ statement: s, scope }) {
  const via = s.via ? `via ${s.via.replace(/^[a-z]+:/, '')}` : '';
  if (scope === 'elsewhere') return `in ${s.app}${via ? `, ${via}` : ''}`;
  if (scope === 'unproven') return `${via || 'the package'}, every wallet (signer not listed as maintainer)`;
  if (scope === 'unused') return `${via}, no longer a direct user in this release`;
  if (s.app) return `community, ${via || 'this wallet'}`;
  return `community, ${via || 'the package'}`;
}

// What others say: statements that concern the row without settling it here,
// made for another wallet, claimed for every wallet by someone not listed as
// the library's maintainer, or signed outside the trusted list. They fold out
// under their count so a reviewer of this wallet can read them and start
// from one ("Adopt" opens the dialog filled from it). The one just published
// from this page starts unfolded.
function othersLine(t, { freshId = null, onEdit = null, upstream = [] } = {}) {
  const list = t.others || [];
  const label = `What others say (${list.length + upstream.length})`;
  return el('details', { className: 'dp-decision__others', open: list.some(o => o.statement.id === freshId) },
    el('summary', { title: 'Statements made for other wallets or by authors whose word does not settle this row, and what scanner ignore files say; shown, not applied' }, label),
    list.map(o => statementLine({ need: null, statement: o.statement, label: otherScopeLabel(o) }, { freshId, onEdit, adopt: o.scope === 'elsewhere' || o.scope === 'unproven' })),
    upstream.map(upstreamLine),
  );
}

// A harvested ignore-file entry: whose file, the reason written next to the
// id (or that there is none), linked to the line. Nobody signed it.
function upstreamLine(h) {
  const repo = String(h.repo || '').replace(/^https:\/\/(github|gitlab)\.com\//, '');
  const whose = h.kind === 'own' ? `this wallet's ${h.file}` : `${h.file} of ${String(h.package || repo).replace(/^[a-z]+:/, '')}`;
  return el('div', { className: 'dp-decision__why dp-decision__upstream', title: `${repo} at ${h.ref}, line ${h.line}` },
    el('span', { className: 'dp-decision__need' }, `${whose}: `),
    el('a', { href: h.url, target: '_blank', rel: 'noopener noreferrer' }, h.reason || 'listed as ignored, no reason given'),
    el('span', { className: 'dp-decision__who' }, ' (ignore file, unsigned)'),
  );
}

// "previously not affected in v3.35.0 (bn.js 5.2.2, now 5.2.1)": a decision
// judged on other versions than this row's (dependency-triage.mjs,
// versionChanges), shown on the reopened row so re-checking starts from it.
export function staleLabel({ statement: s, release, changes }) {
  const what = changes.filter(c => c.what !== 'release').map(c => `${c.what} ${c.was}, now ${c.now}`);
  const why = what.length ? ` (${what.join('; ')})` : ' (versions not recorded there, check again)';
  return `previously ${TRIAGE_LABEL[s.status]}${release ? ` in ${release}` : ''}${why}`;
}

// The row's state from the statements of its direct users, each with its
// reason; "Not assessed" while one is still missing, saying how many are in.
// A row whose decision was made on other versions is open again, with the old one under it;
// a row another statement settles still shows it.
// With `onJudge`, a button opens the dialog that writes a statement for the row.
export function decisionCell(a, { onJudge = null, freshId = null } = {}) {
  const state = triageStateOf(a);
  const d = a.decision;
  const t = a.triage || { needs: [], covered: [], others: [], partial: [] };
  const bits = [];
  const onEdit = onJudge ? (s) => onJudge(a, s) : null;
  if (!d) {
    bits.push(el('span', { className: 'dp-decision dp-decision--undecided', title: 'No trusted statement settles this advisory for this wallet yet' }, 'Not assessed'));
    if (t.covered.length) bits.push(el('div', { className: 'dp-decision__why' }, `${t.covered.length} of ${t.needs.length} direct users assessed`));
    for (const b of t.partial || []) bits.push(statementLine(b, { freshId, onEdit }));
    for (const x of t.stale || []) bits.push(statementLine({ need: null, statement: x.statement, label: staleLabel(x) }, { freshId, onEdit }));
  } else {
    bits.push(el('span', { className: `dp-decision dp-decision--${state}` }, TRIAGE_LABEL[state]));
    for (const b of d.basis) bits.push(statementLine(b, { freshId, onEdit }));
    for (const x of t.stale || []) bits.push(statementLine({ need: null, statement: x.statement, label: staleLabel(x) }, { freshId, onEdit }));
  }
  if (t.others?.length || a.upstream?.length) bits.push(othersLine(t, { freshId, onEdit, upstream: a.upstream || [] }));
  if (onJudge) {
    const judge = el('button', { type: 'button', className: 'dp-judge', title: 'Publish a signed statement on whether this advisory affects the wallet' }, 'Add statement');
    judge.addEventListener('click', () => onJudge(a));
    bits.push(judge);
  }
  return el('div', { className: 'dp-decision-cell' }, bits);
}

// What "cleared" on the severity lines means.
export const CLEARED_TIP_LINES = [
  'Cleared means a reviewer we trust checked the report and signed that it does not affect this app, or that the app already has the fix.',
  'Most reports are not cleared only because nobody has checked them yet. That alone does not mean the app has a problem.',
];

function clearedTip() {
  return CLEARED_TIP_LINES.map(line => el('p', {}, line));
}

// What the vulnerability tile's number counts, how it was found, and what it
// says about the app a visitor has installed.
export function vulnerabilityTipLines(model) {
  const date = model.analysedAt ? `, on ${dateOf(model.analysedAt)}` : '';
  return [
    'This counts published security reports (advisories) that affect a package version used by this app’s source code. Build and test tools count too, since they can change the app. The Where? column says which is which.',
    `Source: the package list in the public source for ${model.ref}, checked against OSV.dev${date}. One report can match several packages.`,
    `A match means the version is affected, not that the affected part is used. ${model.apk ? 'Each row says whether the package is in the released app.' : 'We haven’t checked the released app.'}`,
    'Colour: the highest severity among reports not yet cleared.',
  ];
}

// The vulnerability tile counts every match alike, app, build and tests
// (Leo, 2026-10-26: a build dependency can carry a backdoor too). A row's `part`
// is a guess from a folder name, so the tile does not repeat it as a fact.
function vulnerabilityTile(model) {
  const rows = (model.advisories || []).filter(a => a.severity !== 'malicious');
  const tally = severityTally(model, rows, { explain: true });
  // The number takes the colour of the worst severity still open; once every
  // advisory is cleared it turns green.
  // An incomplete package list cannot show a green "0": it is a lower bound.
  const incomplete = model.lockCoverage && model.lockCoverage.verdict !== 'locked';
  const tone = tally.worstOpen ? `sev-${tally.worstOpen}` : (incomplete ? '' : 'good');
  // Where the matches sit, muted: the total above stays the headline.
  const sc = model.vulnerabilitiesByScope;
  const split = sc ? [[sc.app, 'in the app'], [sc.build, 'in build tooling'], [sc.tests, 'only in tests'], [sc.unknown, 'unclear']]
    .filter(([n]) => n).map(([n, l]) => `${n} ${l}`).join(' · ') : '';
  const lines = vulnerabilityTipLines(model);
  const value = tipTrigger(String(rows.length), () => lines.map(line => el('p', {}, line)), { className: 'dp-term dp-term--value' });
  return tile(value, 'advisory matches', { tone, sub: [
    tally.lines,
    rows.length && split ? el('div', { className: 'dp-tile__line dp-tile__line--muted' }, split) : null,
    rows.length ? el('div', { className: 'dp-tile__caveat' }, model.apk
      ? 'A match means a package version is listed as affected, not that the affected part is used.'
      : 'A match means a package version is listed as affected, not that the affected part is used. The released app itself was not checked for these packages.') : null,
    incomplete ? el('div', { className: 'dp-tile__caveat' }, 'At least this many: part of the build was not checked (see the note below).') : null,
    triageLine(model),
  ] });
}

// "3 decided · 3 under investigation · 409 still to look at" in the
// vulnerability tile: the triage work queue, so a long list is never mistaken for a finished one.
function triageLine(model) {
  const t = model.triage;
  if (!t || !t.total) return null;
  const parts = [`${t.decided} decided`];
  if (t.affected) parts.push(`${t.affected} affected`);
  if (t.not_affected) parts.push(`${t.not_affected} not affected`);
  if (t.fixed) parts.push(`${t.fixed} fixed`);
  if (t.under_investigation) parts.push(`${t.under_investigation} under investigation`);
  const detail = [t.partial ? `${t.partial} partly` : null, t.stale ? `${t.stale} to re-check` : null].filter(Boolean).join(', ');
  parts.push(t.undecided ? `${t.undecided} still to look at${detail ? ` (${detail})` : ''}` : 'nothing left to look at');
  return el('div', { className: 'dp-triage-line' }, parts.join(' · '));
}

// Two lines, "25 other wallets" over "3 on 4.0.0": how many of the other
// checked wallets ship the package at all, and how many this exact version,
// the same wallets the info icon lists. The export's counts include this
// wallet, so one comes off each. A package only this wallet ships says so.
export function usedBy(a, { base = EXPORT_BASE, fetchImpl = globalThis.fetch, appIds = [] } = {}) {
  if (a.products == null) return '–';
  if (a.products <= 1) return el('span', { className: 'dp-products-sub' }, 'only this wallet');
  const others = a.products - 1;
  const same = a.productsSameVersion == null ? null : Math.max(a.productsSameVersion - 1, 0);
  return el('span', {},
    el('span', { className: 'dp-products-line' }, `${others} other ${others === 1 ? 'wallet' : 'wallets'}`, otherProductsTrigger(a, { base, fetchImpl, appIds })),
    same != null ? el('span', { className: 'dp-products-line dp-products-sub' }, `${same || 'none'} on ${a.version || 'this version'}`) : null);
}

// used-by.json (external/source_analysis/export.mjs): which apps ship each
// package with an advisory, at which versions. Fetched once per base, when
// the first list opens; null when the export has none yet or is unreachable.
const usedByFiles = new Map();
function loadUsedBy(base, fetchImpl) {
  if (!usedByFiles.has(base)) {
    const entry = { doc: undefined };
    entry.ready = fetchJson(`${base}/used-by.json`, fetchImpl)
      .catch((error) => { console.warn('Dependencies panel: used-by.json not reachable', error); return null; })
      .then((doc) => { entry.doc = doc; });
    usedByFiles.set(base, entry);
  }
  return usedByFiles.get(base);
}

// The other wallets shipping the advisory's package, linked to their pages,
// those on its exact version first and marked; one entry per listing.
function otherWallets(a, shipping, appIds) {
  const byWallet = new Map();
  for (const [appId, versions] of Object.entries(shipping)) {
    if (appIds.includes(appId)) continue;
    const wallet = walletOf(appId);
    const key = wallet?.url || appId;
    const sameVersion = versions.includes(a.version);
    const seen = byWallet.get(key);
    if (seen) seen.sameVersion ||= sameVersion;
    else byWallet.set(key, { wallet, appId, sameVersion });
  }
  const name = (w) => w.wallet?.title || w.appId;
  return [...byWallet.values()].sort((x, y) => Number(y.sameVersion) - Number(x.sameVersion) || name(x).localeCompare(name(y)));
}

// An info icon after "25 wallets" that lists them in the shared tip. Built
// when it opens, so it names the wallets allWallets.js brought in meanwhile.
function otherProductsTrigger(a, { base, fetchImpl, appIds }) {
  const trigger = tipTrigger(el('span', { html: wsIcon('circle-info') }), () => {
    const file = loadUsedBy(base, fetchImpl);
    if (file.doc === undefined) {
      file.ready.then(() => refreshTip(trigger));
      return [el('p', {}, 'Loading the wallets…')];
    }
    const shipping = file.doc?.packages?.[`${a.ecosystem}:${a.package}`];
    if (!shipping) return [el('p', {}, 'The list of wallets is not available yet.')];
    const items = otherWallets(a, shipping, appIds).map(({ wallet, appId, sameVersion }) =>
      walletItem(wallet, appId, sameVersion && a.version ? el('span', { className: 'dp-tip__same' }, ` on ${a.version}`) : null));
    return [el('p', {}, 'Other wallets that ship ', el('strong', {}, a.package), ':'), el('ul', { className: 'dp-tip__wallets' }, items)];
  }, { className: 'dp-products-info' });
  trigger.setAttribute('aria-label', `Which wallets ship ${a.package}`);
  return trigger;
}

// What each column means, opened from its header. Where? bolds its own labels.
const bold = (text) => el('strong', {}, text);
const HEADER_TIPS = {
  Advisory: () => [el('p', {}, 'A published security warning for this library version. Source: OSV.dev, which gathers GitHub, PyPI, RustSec and others.')],
  Severity: () => [el('p', {}, 'How bad the flaw is if exploited. GitHub\'s reviewed rating, or else the CVSS score. Below it: whether CISA has seen it exploited, and when it became public.')],
  'Where?': () => [el('p', {},
    'Where this library ends up: ', bold('app'), ' (inside the wallet), ', bold('build'), ' (build tools only), ', bold('tests'),
    ' (test tools only), or another part of the repository, like the ', bold('server'), '. ', bold('Unknown'),
    ': the project\'s files don\'t say. If we checked the released APK, a second line says whether the library is in it.')],
  Decision: () => [el('p', {}, 'Is this wallet affected? Answered by signed statements: affected, not affected, fixed or investigating. Anyone can add one; only reviewers WalletScrutiny trusts settle the row. \'Not assessed\' means none has yet.')],
};

// The worst rows, or every row with `showAll` (after a publish, so the judged
// row stays in sight wherever it re-sorts to). "Where?" is left out when no
// row has an answer for it (a Python wallet's requirements.txt says nothing).
function advisoryTable(model, { onJudge = null, freshId = null, showAll = false, usedByOptions = {} } = {}) {
  if (!model.advisories.length) return null;
  const shown = showAll ? model.advisories : model.worst;
  const rest = model.advisories.slice(shown.length);
  const showWhere = !allWhereUnknown(model);
  const rowOptions = { mixedEcosystems: model.ecosystems.length > 1, onJudge, freshId, defaultBranch: model.defaultBranch, showWhere, usedByOptions };
  const body = el('tbody', {}, shown.map(a => advisoryRow(a, rowOptions)));
  const table = el('table', { className: 'dp-table dp-adv-table' },
    el('thead', {}, el('tr', {},
      ['Package', 'Advisory', showWhere ? 'Where?' : null, 'Also used by', 'Decision'].filter(Boolean)
        .map(h => el('th', {}, HEADER_TIPS[h] ? tipTrigger(h, HEADER_TIPS[h], { className: 'dp-term dp-th-term' }) : h)),
    )),
    body,
  );
  const wrap = el('div', { className: 'dp-table-wrap' }, table);
  if (rest.length) {
    // the count, the faded last row and the bar under it say the list goes on
    const total = model.advisories.length.toLocaleString('en-US');
    const status = el('p', { className: 'dpt-status dp-adv-status', role: 'status' }, `${total} advisories, showing the ${shown.length} worst.`);
    table.classList.add('dp-table--cut');
    const more = el('button', { type: 'button', className: 'dp-more-bar dp-more' }, `Show ${rest.length.toLocaleString('en-US')} more`);
    more.addEventListener('click', () => {
      for (const a of rest) body.appendChild(advisoryRow(a, rowOptions));
      table.classList.remove('dp-table--cut');
      status.textContent = `${total} advisories.`;
      more.remove();
    });
    wrap.prepend(status);
    wrap.appendChild(more);
  }
  return wrap;
}

// The table, and under it the advisories left out for a backported fix.
function advisoriesBlock(model, options) {
  const table = advisoryTable(model, options);
  const note = backportedNote(model);
  if (!note) return table;
  return el('div', {}, table || el('p', { className: 'dpt-intro' }, 'No published advisories found for this release.'), note);
}

// No advisory row says where its package ends up. The released-APK line
// also lives in that column, so a row with one keeps the column.
function allWhereUnknown(model) {
  return model.advisories?.length > 0 && model.advisories.every(a => whereOf(a) === 'unknown' && !inApkLine(a));
}

function headline(model) {
  const bits = [
    el('span', {}, 'Checked release ', el('b', {}, model.ref), model.commit ? ` (source tag, commit ${model.commit})` : ' (source tag)'),
  ];
  if (model.analysedAt) bits.push(el('span', {}, 'Checked on ', el('b', {}, dateOf(model.analysedAt))));
  if (model.recheckFailed) {
    const f = model.recheckFailed;
    bits.push(el('span', { className: 'dp-recheck-failed' }, 'Re-check failed on ', el('b', {}, dateOf(f.at))));
  }
  const line = el('p', { className: 'dp-headline' });
  bits.forEach((b, i) => { if (i) line.append(' · '); line.append(b); });
  return line;
}

// Lock coverage (external/source_analysis/plugins/lock-coverage.mjs): what
// this check could not see, said to the reader, with what would fix it in a
// toggletip. "0 advisories" must not read as "nothing wrong" when the list
// of packages is incomplete.
const LOCKFILE_KIND = {
  pub: 'Flutter (pubspec.lock)', go: 'Go (go.sum)', cocoapods: 'CocoaPods (Podfile.lock)',
  swiftpm: 'Swift (Package.resolved)', carthage: 'Carthage (Cartfile.resolved)', npm: 'npm (pnpm or bun lockfile)',
  pip: 'Python (poetry, uv, Pipfile or pdm lockfile)', 'esp-idf': 'ESP-IDF (dependencies.lock)', 'c/c++': 'C/C++ build',
};
const fileList = (files, count) => {
  const out = [];
  files.forEach((f, i) => { if (i) out.push(', '); out.push(el('code', {}, f)); });
  if (count > files.length) out.push(` and ${count - files.length} more`);
  return out;
};

// What could not be seen, in words: "2 manifests without a lockfile, 1 download without a hash check".
export function coverageGaps(c) {
  const gaps = [];
  if (c.missingCount) gaps.push(plural(c.missingCount, 'dependency file without a lockfile', 'dependency files without a lockfile'));
  if (c.floating) gaps.push(plural(c.floating, 'version range', 'version ranges'));
  if (c.downloadCount) gaps.push(plural(c.downloadCount, 'download without a hash check', 'downloads without a hash check'));
  if (c.binaryCount) gaps.push(plural(c.binaryCount, 'committed binary', 'committed binaries'));
  const kinds = [...new Set(c.unread.map(u => LOCKFILE_KIND[u.ecosystem] || u.ecosystem))];
  if (kinds.length) gaps.push(`the ${kinds.join(', ')} part${kinds.length > 1 ? 's' : ''}, which this check does not read yet`);
  return gaps;
}

// The toggletip: what the wallet team can do, item by item, and what a reader can do.
export function coverageTipLines(c) {
  const lines = [el('p', {}, el('b', {}, 'What would fix it'))];
  if (c.missingCount) lines.push(el('p', {}, 'Wallet team: commit the lockfile your package manager writes for ', ...fileList(c.missing.map(m => m.manifest), c.missingCount), '.'));
  const rangeFiles = c.floatingFiles?.length ? [' in ', ...fileList(c.floatingFiles, c.floatingFiles.length)] : [];
  if (c.floating) lines.push(el('p', {}, 'Wallet team: replace version ranges (like ', el('code', {}, '1.+'), ' or ', el('code', {}, '^2.0'), ') with exact versions', ...rangeFiles, ', or add a lockfile.'));
  if (c.downloadCount) lines.push(el('p', {}, 'Wallet team: check the hash of what the build downloads (', el('code', {}, 'sha256sum -c'), ', or an image ', el('code', {}, '@sha256:'), ' digest) in ', ...fileList(c.downloads.map(d => `${d.file}:${d.line}`), c.downloadPlaceCount ?? c.downloadCount), '.'));
  if (c.binaryCount) lines.push(el('p', {}, 'Wallet team: build these from source, or say where each comes from with its hash: ', ...fileList(c.binaries, c.binaryCount), '.'));
  const native = c.unread.filter(u => u.ecosystem === 'c/c++');
  const unread = c.unread.filter(u => u.ecosystem !== 'c/c++');
  if (native.length) lines.push(el('p', {}, 'Wallet team: C and C++ have no lockfile. Bring each library in as a git submodule, which this check follows, or list its version and hash next to the build.'));
  const unreadCount = c.unreadCount - native.length;
  if (unread.length) lines.push(el('p', {}, 'Nothing for the wallet team here: ', ...fileList(unread.map(u => u.lockfile), unreadCount), unreadCount === 1 ? ' exists, but this check cannot read it yet.' : ' exist, but this check cannot read them yet.', ' That is on us.'));
  // Something only the wallet team can fix: a reader can pass it on.
  const forTheTeam = c.missingCount || c.floating || c.downloadCount || c.binaryCount || native.length;
  lines.push(el('p', {}, forTheTeam
    ? 'Using this wallet? Send the list above to its team. Until then, treat the advisory count as a lower bound.'
    : 'Using this wallet? Treat the advisory count as a lower bound until this check reads those files.'));
  return lines;
}

// The verifier's build-lock.json (external/source_analysis/plugins/build-lock.mjs):
// why a file was not used, and what the build downloaded that the resolved list
// does not show, or the other way round.
function buildLockNotices(model) {
  const b = model.buildLock;
  if (!b) return [];
  const items = [];
  // a few names inline; the export keeps more
  const some = (d) => d.names.slice(0, 5).join(', ') + (d.count > Math.min(d.names.length, 5) ? ` and ${d.count - Math.min(d.names.length, 5)} more` : '');
  for (const f of b.files) {
    if (f.verifier === 'unlisted') items.push('A build-lock.json attached to this verification is from a verifier not on the list, so its list was not used.');
    else if (f.problem === 'not-found' || f.problem === 'unavailable') items.push('A build-lock.json attached to this verification could not be downloaded from files.nostr.info, so it was not read.');
    else if (f.problem === 'too-large') items.push('A build-lock.json attached to this verification is too large to read, so it was not read.');
    else if (f.problem === 'hash-mismatch') items.push('A build-lock.json attached to this verification did not match its published hash, so it was not read.');
    else if (f.problem) items.push('A file attached to this verification as build-lock.json was not written by ws-buildlock.sh, so it was not read.');
    else if (f.match === 'another-build') {
      const what = (f.differ || []).map(d => `${d.field === 'appVersion' ? 'version' : d.field === 'appId' ? 'app' : d.field} ${d.file} in the file, ${d.event ?? 'none'} in the verification`).join('; ');
      items.push(el('span', {}, el('b', {}, 'Belongs to another build: '), `a build-lock.json attached to this verification is from a different build (${what}), so its list was not used.`));
    } else if (f.match === 'not-tied') {
      items.push('A build-lock.json attached to this verification does not say which app, version and platform it was built for, so it is not tied to this build and its list was not used.');
    }
    // jsLockfiles of ws-buildlock.sh 0.4.0: a lockfile the build left different from the committed one
    if (!f.problem && f.match === 'ok' && f.changedLockfiles?.length) {
      items.push(el('span', {}, el('b', {}, 'Lockfile changed: '), `the build changed ${f.changedLockfiles.join(', ')} from what the release commits, so it may have installed other versions than the release lists.`));
    }
  }
  for (const name of b.misnamed) items.push(el('span', {}, el('b', {}, 'Misnamed: '), `"${name}" looks like the build's download list, but only a file named exactly build-lock.json is read.`));
  // a build of other packages with no Gradle module says nothing about Gradle
  if (b.modules !== null && (b.modules > 0 || !(b.npm || b.pub || b.cargo))) {
    const parts = [`The build downloaded ${b.modules} Gradle modules (from the verifier's build-lock.json), and the ones with code were checked for advisories too.`];
    if (b.builtNotResolved.count) parts.push(` ${b.builtNotResolved.count} of them are not in the resolved list: ${some(b.builtNotResolved)}.`);
    if (b.descriptionsOnly.count) parts.push(` ${b.descriptionsOnly.count} downloaded descriptions without code (.pom or .module files only) were not counted: ${some(b.descriptionsOnly)}.`);
    if (b.resolvedNotBuilt.count) parts.push(` ${b.resolvedNotBuilt.count} resolved modules were never downloaded by the build: ${some(b.resolvedNotBuilt)}.`);
    items.push(parts.join(''));
  }
  if (b.npm) {
    const n = b.npm;
    const parts = [`The verifier's build-lock.json lists ${n.packages} JavaScript packages for this build, and they were checked for advisories too.`];
    if (n.builtNotResolved.count) parts.push(` ${n.builtNotResolved.count} of them are not in the release's lockfiles: ${some(n.builtNotResolved)}.`);
    if (n.resolvedNotBuilt.count) parts.push(` ${n.resolvedNotBuilt.count} packages in the release's lockfiles are not in the build's list: ${some(n.resolvedNotBuilt)}.`);
    // Yarn 1 and bun keep no record of what they installed (scripts/rb/ws-buildlock.sh)
    if (n.fromLockfile.length) {
      parts.push(` The list from ${n.fromLockfile.join(', ')} is the lockfile as the build left it, not a record of what was installed, so it may name more than the app uses, such as packages for other platforms or developer tools.`);
    }
    items.push(parts.join(''));
  }
  for (const [d, label] of [[b.pub, 'Dart'], [b.cargo, 'Rust']]) {
    if (!d) continue;
    const parts = [`The verifier's build-lock.json lists ${d.packages} ${label} packages for this build, and they were checked for advisories too${d.fromGit ? `, except ${d.fromGit} taken straight from git, which can't be looked up` : ''}.`];
    if (d.builtNotResolved.count) parts.push(` ${d.builtNotResolved.count} of them are not in the release's lockfiles: ${some(d.builtNotResolved)}.`);
    if (d.resolvedNotBuilt.count) parts.push(` ${d.resolvedNotBuilt.count} packages in the release's lockfiles are not in the build's list: ${some(d.resolvedNotBuilt)}.`);
    items.push(parts.join(''));
  }
  return items;
}

function coverageNotice(model) {
  const c = model.lockCoverage;
  if (!c || c.verdict === 'locked') return null;
  // A release with only submodules already says so in its status notice.
  if (c.verdict === 'none') return model.submodules ? null : el('span', { className: 'dp-coverage' }, 'This check found no dependency files in this release, so its dependencies are unknown, not absent.');
  const gaps = coverageGaps(c);
  const lead = c.verdict === 'unknown'
    ? 'This check could read only part of this release\'s dependencies'
    : 'Part of this release\'s build is not pinned to exact versions, so it can pull different code without any change to its source';
  return el('span', { className: 'dp-coverage' },
    el('b', {}, 'Incomplete check: '), `${lead}${gaps.length ? `: ${gaps.join(', ')}` : ''}. Those parts were not checked for advisories. `,
    tipTrigger('What would fix it?', () => coverageTipLines(c)));
}

function notices(model, { triageFailed = false } = {}) {
  const items = [];
  // A package OSV lists as malicious outranks everything else on the panel:
  // it is checked by hand (the registry package, not a workspace or an alias)
  // and the team is alerted (external/source_analysis/alerts.mjs).
  const malicious = (model.advisories || []).filter(a => a.severity === 'malicious');
  if (malicious.length) {
    items.push(el('span', { className: 'dp-malware' }, el('b', {}, 'Possible malware: '),
      malicious.map(a => `${a.package}@${a.version} (${a.id})`).join(', '),
      ` is listed on OSV.dev as malicious. A person is checking whether the lockfile really installs that registry package; until then this is a lead, not a finding. It matters even when only the build uses it: build code can change the app.`));
  }
  // issue 1002: without statements.json no statement is shown and the relays are not asked
  if (triageFailed && model.advisories?.length) {
    items.push(el('span', { className: 'dp-triage-failed' }, el('b', {}, 'Statements not loaded: '),
      'the list of statements on these advisories (statements.json) could not be loaded, so no decisions or "What others say" are shown, and the relays were not asked for newer ones. Reload the page to try again.'));
  }
  if (model.recheckFailed) {
    const f = model.recheckFailed;
    items.push(`A re-check of ${model.ref} on ${dateOf(f.at)} failed${f.error ? ` (${f.error})` : ''}; what is shown is from the check that worked${model.analysedAt ? `, on ${dateOf(model.analysedAt)}` : ''}.`);
  }
  for (const f of model.selectedVersion ? [] : model.newerFailed) {
    items.push(`The check of ${f.ref} failed${f.error ? ` (${f.error})` : ''}; showing the last release that was checked.`);
  }
  const coverage = coverageNotice(model);
  if (coverage) items.push(coverage);
  items.push(...buildLockNotices(model));
  if (model.unlisted?.length) {
    const names = model.unlisted.slice(0, 3).join(', ') + (model.unlisted.length > 3 ? ` and ${model.unlisted.length - 3} more` : '');
    items.push(el('span', {}, el('b', {}, 'Unchecked guess: '), `${names} may belong to another product, judging by the name. Nobody has checked, so it is still counted here.`));
  }
  if (model.unprovenPip?.length) {
    const names = model.unprovenPip.slice(0, 3).join(', ') + (model.unprovenPip.length > 3 ? ` and ${model.unprovenPip.length - 3} more` : '');
    items.push(el('span', {}, el('b', {}, 'Direct or transitive not known: '), `${names} ${model.unprovenPip.length > 1 ? 'do' : 'does'} not say which packages the app asks for and which came with them, so they are counted as unknown until someone checks.`));
  }
  if (model.unchecked) {
    const why = model.uncheckedBreakdown.map(u => `${u.count} ${u.label}`).join(', ');
    items.push(`${model.unchecked} of the ${model.repoPackages ?? model.packages} packages${model.notInApp ? ' in this repository' : ''} could not be checked for advisories${why ? ` (${why})` : ''}; that is not the same as "no problems".`);
  }
  // "unsupported" means the app type is unknown, not that nothing was read: Bitkey has lockfiles.
  if (model.status === 'unsupported' && model.submodules && !model.repoPackages) {
    items.push('No lockfile this check reads was found in this release, so only its git submodules were checked.');
  } else if (model.status === 'unsupported' && coverage) {
    // the coverage notice already says what was not read, in words
  } else if (model.status !== 'ok') {
    items.push(`This check ended with status "${model.status}"${model.error ? `: ${model.error}` : ''}.`);
  }
  if (model.apk) {
    const k = model.apk;
    const parts = [`Checked against the released APK${k.name ? ` ${k.name}` : ''}${k.sha256 ? ` (sha256 ${k.sha256.slice(0, 12)}…)` : ''}: ${k.present} of the ${k.declared} declared Maven/Gradle packages are in it${k.cantTell ? `, ${k.cantTell} can't be told` : ''}`];
    if (k.native) parts.push(`${k.nativeIdentical} of ${k.native} native libraries are the same code as the published packages${k.nativeDiffers ? `, ${k.nativeDiffers} differ` : ''}`);
    if (k.undeclaredNative.length) parts.push(`no dependency declares ${k.undeclaredNative.join(', ')}`);
    if (k.undeclaredClasses) parts.push(`${k.undeclaredClasses} classes come from no declared package (${k.undeclaredPackages.join(', ')}${k.undeclaredPackages.length < 5 ? '' : ', …'}), the wallet's own code among them`);
    items.push(`${parts.join('; ')}.`);
  }
  return items.length ? el('ul', { className: 'dp-notices' }, items.map(t => el('li', {}, t))) : null;
}

function howToRead(model) {
  // one paragraph per topic; folded, only the first shows
  const paragraphs = [];
  let parts = [el('b', {}, 'How to read this. ')];
  const next = () => { if (parts.length) paragraphs.push(parts); parts = []; };
  parts.push('"Direct" dependencies are the packages the wallet imports itself; "transitive" ones arrive through them, and the line under a package name says through which. ');
  if (model.directUnknown) parts.push(`For ${model.directUnknown} packages the files do not say whether the wallet imports them or they arrive through another package, so they are counted as "unknown", not as transitive. `);
  next();
  if (model.unchecked) parts.push('A package "could not be checked" when it has no exact registry version to look up (a version range, a git reference, no version recorded). ');
  parts.push('Results are a snapshot from the check date; new advisories may appear later. ');
  next();
  parts.push('A listed advisory is not a defect in the wallet: it says that a version with a published advisory is present, nothing more. Leaving such a version in place can be the right call, when the vulnerable code is never reached or the flaw needs a position an attacker does not have here; that is a decision per advisory. ');
  if (model.signals) {
    parts.push('Under the severity, "exploited in the wild" means CISA lists the advisory as exploited somewhere and "public since" is when the advisory was published; both are about the advisory, not this wallet. ');
  }
  parts.push('We do not rank wallets by this number. ');
  next();
  const t = model.triage;
  if (t && t.total) {
    parts.push('A decision is keyed by the advisory and the package\'s direct user (the line under the package name), and made for this wallet: a row is settled once every direct user has a statement, the wallet itself counting as one when it imports the package. What another wallet concluded about the same direct user is listed under "What others say" and can be adopted after a look, but it never settles a row here; only a statement by the direct user\'s listed maintainer holds for every wallet. ');
    parts.push(t.decided
      ? `The "Decision" column shows ${t.decided} of ${t.total} advisories settled that way, each with its reasons and signers; the rest nobody has judged yet. `
      : 'Nobody has made those statements for this wallet\'s advisories yet, which is what the empty "Decision" column says. ');
    parts.push('"Add statement" on a row writes one: signed with your Nostr browser extension, published to the relays, shown here at once and on every wallet page after the next site build. Anyone can publish; whose statements settle rows is a list the site keeps, the others are shown. ');
  }
  next();
  parts.push('Which app a dependency file belongs to comes from a short hand-made list, made by reading each wallet\'s build files. It is not a check of the released app. A file not on the list counts on every page, so the numbers can be too high. "Where?" labels such as "website" or "desktop app" are guesses from folder names. ');
  if (allWhereUnknown(model)) {
    parts.push('The files do not say whether any package with an advisory ends up in the app, the build tooling or the tests, so the table has no Where? column. ');
  } else if (model.byScope) {
    const b = model.byScope;
    parts.push(`"Where?" says where a package ends up: ${b.app} in the app, ${b.build} in the build tooling, ${b.tests} only in tests`);
    parts.push(b.unknown ? `, and ${b.unknown} the files do not say ("unknown"). ` : '. ');
    parts.push('A build or test dependency can still hurt the product (an install script runs on the developer\'s machine), so every advisory needs its own look. ');
  } else if (model.whereUnknown) {
    parts.push(`"unknown" in the Where? column means the files do not say whether the package ends up in the app, the build tooling or the tests (${model.whereUnknown} packages). `);
  }
  parts.push('"Also used by" counts how many of the other wallets we have checked ship the package in any version, and how many this exact version: a package shared by many wallets is a shared risk, not a problem with this one. ');
  next();
  if (model.lockfiles.length) {
    parts.push('Files read: ');
    model.lockfiles.forEach((l, i) => { if (i) parts.push(', '); parts.push(el('code', {}, l)); });
    parts.push('. ');
  }
  if (model.diff) {
    const d = model.diff;
    parts.push(`Since ${d.ref}: ${d.added} packages added, ${d.removed} removed, ${d.changed} updated`);
    parts.push(d.integrityChangedAtSameVersion.length
      ? `, and ${d.integrityChangedAtSameVersion.length} changed content at the same version (${d.integrityChangedAtSameVersion.join(', ')}). `
      : ', none changed content at the same version. ');
  }
  next();
  // three lines, then "Read more": in full it is taller than a phone screen
  const text = el('div', { className: 'dp-note-text', id: `dp-note-${Math.random().toString(36).slice(2, 8)}` }, paragraphs.map(p => el('p', {}, p)));
  const more = el('button', { type: 'button', className: 'dp-note-more', 'aria-controls': text.id, 'aria-expanded': 'false' }, 'Read more');
  more.addEventListener('click', () => {
    const open = more.getAttribute('aria-expanded') !== 'true';
    text.classList.toggle('dp-note-text--open', open);
    more.setAttribute('aria-expanded', String(open));
    more.textContent = open ? 'Read less' : 'Read more';
  });
  return el('div', { className: 'dp-note' }, [text, more]);
}

function actions(model, { appId, base, fetchImpl }) {
  const csv = el('button', { type: 'button', className: 'btn-small dp-csv' }, 'Download CSV');
  csv.addEventListener('click', async () => {
    csv.disabled = true;
    try {
      const data = await fetchJson(`${base}/apps/${safeName(appId)}/${safeName(model.ref)}/dependencies.json`, fetchImpl);
      const text = csvOf(data?.dependencies || [], model.allAdvisories || model.advisories);
      const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
      const a = el('a', { href: url, download: `${appId}-${model.ref}-dependencies.csv` });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      console.error('Dependencies CSV download failed', error);
    } finally {
      csv.disabled = false;
    }
  });
  return el('div', { className: 'dp-actions' }, csv);
}

// The panel element for a model; exported for tests. `onJudge(advisory)`
// puts a Judge button on every row; after a publish, `flash` is the line
// above the table saying so, `freshId` the statement to mark, and every row
// is shown so the judged one stays in sight wherever it re-sorts to.
// Below the tiles everything starts folded behind one link; `expanded` opens
// it, `onToggle(open)` hears the reader open or close it. `triageFailed`:
// statements.json did not load, said in the notices.
export function panelElement(model, { appId, wallet = appId, base = EXPORT_BASE, fetchImpl = globalThis.fetch, onJudge = null, flash = null, freshId = null, showAll = false, trusted = [], expanded = false, onToggle = null, triageFailed = false } = {}) {
  // No lockfile was read (a C/C++ release with only submodules, or a Flutter one): zeros here would read as clean.
  const tiles = !model.packages && (model.submodules || model.status === 'unsupported' || model.notInApp) ? null : el('div', { className: 'dp-tiles' },
    vulnerabilityTile(model),
    tile(model.packages, 'dependencies', { sub: `${model.direct} direct · ${model.transitive} transitive${model.directUnknown ? ` · ${model.directUnknown} unknown` : ''}`, extra: historyChart(model.history) }),
    // rebuilds before malware: the malware count is almost always 0
    rebuildTile(model.rebuilds, model.repoPackages ?? model.packages, tile),
    model.malware
      ? tile(model.malware, 'possible malware', { tone: 'bad', sub: 'being checked by a person; see the note below' })
      : malwareFreeTile(model.malware),
  );
  const rest = [
    treeTabs(model, advisoriesBlock(model, { onJudge, freshId, showAll, usedByOptions: { base, fetchImpl, appIds: [...(model.appIds || []), appId] } }), { appId, base, fetchImpl, label: `${wallet} ${model.ref}` }),
    model.advisories.length ? trustedLine(trusted) : null,
    submodulesSection(model, { appId, base, fetchImpl }),
    howToRead(model),
    SHOW_CSV ? actions(model, { appId, base, fetchImpl }) : null,
  ];
  return el('div', { className: 'dp-panel' },
    el('div', { className: 'dp-top' },
      headline(model),
      el('span', { className: 'dp-badge' }, 'Measurement only · not part of the verdict'),
    ),
    flash ? el('p', { className: 'dp-flash', role: 'status' }, flash) : null,
    tiles,
    notices(model, { triageFailed }),
    sortingElement(model.sorting),
    model.notInApp ? el('p', { className: 'dp-not-in-app' }, `${notInAppText(model.notInApp)} Sorted by file path from the wallet's build files; not a check of the released app.`) : null,
    // without the tiles there is nothing to fold under
    tiles ? foldedDetails(model, rest, { expanded: expanded || showAll, onToggle }) : rest,
  );
}

// "See 38 Advisories and Dependency Tree": the count is the advisory tile's.
export function detailsLinkText(model, open = false) {
  const n = (model.advisories || []).filter(a => a.severity !== 'malicious').length;
  const what = !model.packages ? 'Details'
    : n ? `${open ? '' : `${n} `}${n === 1 ? 'Advisory' : 'Advisories'} and Dependency Tree` : 'Dependency Tree';
  return `${open ? 'Hide' : 'See'} ${what}`;
}

function foldedDetails(model, rest, { expanded, onToggle }) {
  const body = el('div', { className: 'dp-details', id: `dp-details-${Math.random().toString(36).slice(2, 8)}` }, rest);
  const link = el('button', { type: 'button', className: 'dp-details-link', 'aria-controls': body.id });
  const set = (open) => {
    body.hidden = !open;
    link.setAttribute('aria-expanded', String(open));
    link.textContent = detailsLinkText(model, open);
  };
  set(expanded);
  link.addEventListener('click', () => {
    const open = body.hidden;
    set(open);
    onToggle?.(open);
  });
  return [link, body];
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// "Which files count: [Checked by a person] A person chose ...". One pill colour for both, so
// none of them reads as saying the wallet is safe.
function sortingElement(sorting) {
  const label = sortingLabel(sorting);
  if (!label) return null;
  return el('p', { className: 'dp-sorting' }, 'Which files count: ', el('span', { className: 'dp-badge' }, label.pill), ` ${label.text}`);
}

// Submodule rows (external/source_analysis/submoduleIdentity.mjs), as words.
export function submoduleIdentityText(r) {
  const id = r.identity || {};
  // how many files the copy changed; an older export lists them
  const changed = id.filesChanged ?? id.files?.length;
  if (r.error) return `Could not be checked: ${r.error}`;
  if (r.firstParty) return "The wallet's own code";
  switch (id.status) {
    case 'upstream-tag': return `Upstream release ${id.tag}, unmodified${id.viaTree ? ' (same files, other history)' : ''}`;
    case 'upstream-commit': return id.base ? `Upstream code, ${plural(id.ahead, 'commit')} after ${id.base}, unmodified` : 'Upstream code, unmodified';
    case 'derived': return `Modified: ${id.base} plus ${plural(id.ahead, 'commit')} upstream does not have${changed != null ? ` (${plural(changed, 'file')} changed)` : ''}`;
    case 'unknown-origin': return 'No upstream release in its history';
    default: return 'Unknown';
  }
}

export function submoduleScopeText(r) {
  const s = r.scope;
  if (!s || s.status === 'assumed') return 'May be';
  return `${s.status === 'test-only' ? 'No, tests only' : 'No'}: ${s.why}`;
}

const HINT_TEXT = {
  'fix-in-history': 'fix commit present',
  'fix-patch-present': 'fix patch present',
  'fix-patch-absent': 'fix patch applies, so likely missing',
  'cant-tell': "can't tell",
};

function osvLinks(ids) {
  const out = [];
  ids.forEach((id, i) => { if (i) out.push(', '); out.push(el('a', { href: `${OSV_URL}${encodeURIComponent(id)}`, target: '_blank', rel: 'noopener noreferrer' }, id)); });
  return out;
}

// The submodule's name, linked to its repository. The URL is whatever the
// wallet's .gitmodules says, so only an http(s) one becomes a link.
function submoduleNameCell(r) {
  const name = r.path.split('/').pop();
  const href = evidenceUrl(String(r.url || '').replace(/\.git$/, ''));
  return href ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', title: r.path }, name) : el('span', { title: r.path }, name);
}

function submoduleAdvisoryCell(r) {
  const a = r.advisories;
  if (!a) return '';
  if (a.status === 'affected') return el('span', {}, `${a.applies.length} listed: `, osvLinks(a.applies));
  if (a.status === 'none-listed') return 'None listed';
  if (a.status === 'none-listed-for-base') return `None listed for ${a.base}; the changes on top are unreviewed`;
  if (a.unknown?.length) {
    return el('span', {}, `Status unknown: ${a.unknown.length} listed for ${a.base}, OSV cannot tell for a modified copy.`,
      el('ul', { className: 'dp-sub-hints' }, a.unknown.map(u => el('li', {}, osvLinks([u.id]), `: ${HINT_TEXT[u.hint] || u.hint}`))));
  }
  return 'Unknown';
}

export function submodulesSummaryText(s) {
  const mayBe = s.total - s.notInApp - s.errors;
  const parts = [plural(s.total, 'library', 'libraries')];
  if (s.firstParty) parts.push(`${s.firstParty} of them the wallet's own`);
  if (s.notInApp) parts.push(`${s.notInApp} not in the app (tests, or folders the build does not use)`);
  if (s.errors) parts.push(`${s.errors} could not be checked`);
  let text = `${parts.join(', ')}. `;
  text += `Of the ${mayBe} that may be in the app, ${s.affected ? `${plural(s.affected, 'unmodified upstream copy', 'unmodified upstream copies')} ${s.affected === 1 ? 'has' : 'have'} ${plural(s.advisories, 'listed advisory', 'listed advisories')}` : 'no unmodified upstream copy has listed advisories'}`;
  if (s.derived) text += `; ${plural(s.derived, 'is a modified copy', 'are modified copies')}, where upstream advisories may or may not apply${s.advisoriesUnknown ? ` (${s.advisoriesUnknown} to check)` : ''}`;
  if (s.unknownOrigin) text += `; ${s.unknownOrigin} with no upstream release found`;
  return `${text}.`;
}

// The release's git submodules: a summary line, and the rows (submodules.json) when opened.
function submodulesSection(model, { appId, base, fetchImpl }) {
  const s = model.submodules;
  if (!s) return null;
  const body = el('div', { className: 'dp-sub-body' }, el('p', { className: 'dpt-intro' }, 'Loading…'));
  const details = el('details', { className: 'dp-submodules' },
    el('summary', {}, el('b', {}, 'Libraries pinned as git submodules. '), submodulesSummaryText(s)),
    body);
  let loaded = false;
  details.addEventListener('toggle', () => {
    if (!details.open || loaded) return;
    loaded = true;
    fetchJson(`${base}/apps/${safeName(appId)}/${safeName(model.ref)}/submodules.json`, fetchImpl).then((data) => {
      if (!data?.rows?.length) throw new Error('empty');
      body.replaceChildren(
        el('p', { className: 'dpt-intro' }, 'Each row is three separate claims. "What it is" compares the pinned commit with the library\'s upstream repository. Advisories are those OSV.dev lists for that upstream commit, so they only carry over to an unmodified copy; for a modified one the fix hints are leads, and reading the changes is code review. "In the app" is read from the build files; "May be" is not proof that the code is compiled in. The release\'s reproducible-build status covers whatever is built in.'),
        el('table', { className: 'dp-table dp-sub-table' },
          el('thead', {}, el('tr', {}, ['Library', 'Pinned at', 'What it is', 'In the app', 'Advisories'].map(h => el('th', {}, h)))),
          el('tbody', {}, data.rows.map(r => el('tr', { className: r.scope && r.scope.status !== 'assumed' ? 'dp-sub-out' : '' },
            el('td', {}, submoduleNameCell(r),
              el('div', { className: 'dp-via' }, r.path), r.upstream ? el('div', { className: 'dp-via' }, `fork of ${r.upstream.replace(/\.git$/, '')}`) : null),
            el('td', {}, el('code', {}, r.identity?.tag || String(r.commit).slice(0, 10))),
            el('td', {}, submoduleIdentityText(r)),
            el('td', {}, submoduleScopeText(r)),
            el('td', {}, submoduleAdvisoryCell(r)),
          )))));
    }).catch((error) => {
      console.warn('Submodules not available', error);
      loaded = false;
      body.replaceChildren(el('p', { className: 'dpt-intro' }, 'The submodule list for this release could not be loaded.'));
    });
  });
  return details;
}

// What OSS Rebuild's attestations say, fetched on the first info icon opened:
// the app's rebuild-details.json, one file for all its releases, or the
// release's own from an export that still writes one per release; null when
// there is neither.
export function rebuildDetailsLoader(appDir, ref, fetchImpl) {
  let entry = null;
  return () => {
    if (!entry) {
      entry = { doc: undefined };
      entry.ready = fetchOnce(`${appDir}/rebuild-details.json`, fetchImpl)
        .then(doc => doc || fetchJson(`${appDir}/${ref}/rebuild-details.json`, fetchImpl))
        .catch(() => null).then((doc) => { entry.doc = doc; });
    }
    return entry;
  };
}

// "Advisories" (the table) and "Dependency tree" tabs. The tree's file (the
// release's full dependency list) is fetched when its tab is first opened.
function treeTabs(model, table, { appId, base, fetchImpl, label }) {
  if (!(model.repoPackages ?? model.packages)) return table;
  const tabs = [];
  const panes = [];
  let loaded = false;
  const appDir = `${base}/apps/${safeName(appId)}`;
  const dir = `${appDir}/${safeName(model.ref)}`;
  const treePane = el('div', { className: 'dp-tabpanel', role: 'tabpanel', hidden: true }, el('p', { className: 'dpt-intro' }, 'Loading the dependency list…'));
  const rebuildPane = el('div', { className: 'dp-tabpanel', role: 'tabpanel', hidden: true }, el('p', { className: 'dpt-intro' }, 'Loading the rebuild results…'));
  const tablePane = el('div', { className: 'dp-tabpanel', role: 'tabpanel' }, table || el('p', { className: 'dpt-intro' }, 'No published advisories found for this release.'));
  const select = (i) => {
    tabs.forEach((t, j) => { t.setAttribute('aria-selected', String(i === j)); t.tabIndex = i === j ? 0 : -1; panes[j].hidden = i !== j; });
    if (i >= 1 && !loaded) {
      loaded = true;
      Promise.all([
        fetchJson(`${dir}/dependencies.json`, fetchImpl),
        model.rebuilds ? fetchJson(`${dir}/rebuilds.json`, fetchImpl).then(withClaimUrls).catch(() => null) : null,
      ]).then(([data, rebuilds]) => {
        if (!data?.dependencies?.length) throw new Error('empty');
        // a row's product from the export's file sorting (issue 994); none says "this app"
        treePane.replaceChildren(treeElement({ dependencies: data.dependencies, advisories: model.allAdvisories || model.advisories, wallet: label, rebuilds: rebuildIndex(rebuilds), productOf: row => row.target ?? null, counted: model.counted }));
        rebuildPane.replaceChildren(rebuilds ? rebuildsElement(rebuilds, data.dependencies, { loadDetails: rebuildDetailsLoader(appDir, safeName(model.ref), fetchImpl) }) : el('p', { className: 'dpt-intro' }, 'No rebuild results for this release.'));
      }).catch((error) => {
        console.warn('Dependency tree not available', error);
        loaded = false;
        treePane.replaceChildren(el('p', { className: 'dpt-intro' }, 'The dependency list for this release could not be loaded.'));
      });
    }
  };
  const names = [['Advisories', tablePane], ['Dependency tree', treePane]];
  if (model.rebuilds) names.push(['Rebuilds', rebuildPane]);
  names.forEach(([name, pane], i) => {
    const tab = el('button', { type: 'button', className: 'dp-tab', role: 'tab', 'aria-selected': String(i === 0), tabindex: i === 0 ? '0' : '-1' }, name);
    tab.addEventListener('click', () => select(i));
    tab.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { const j = (i + (e.key === 'ArrowRight' ? 1 : names.length - 1)) % names.length; select(j); tabs[j].focus(); e.preventDefault(); }
    });
    tabs.push(tab); panes.push(pane);
  });
  return el('div', { className: 'dp-tabs' }, el('div', { className: 'dp-tablist', role: 'tablist' }, tabs), ...panes);
}

// "Your statement on GHSA-… is published (3 of 6 relays): this page shows it now, every wallet page after the next site build."
export function publishedFlash(statement, summary) {
  const where = summary?.settles === false ? 'shown under "What others say" here' : 'this page shows it now';
  return `Your statement on ${statement.vulns[0]} is published (${summary?.successful ?? '?'} of ${summary?.total ?? '?'} relays accepted it): ${where}, every wallet page after the next site build.`;
}

/**
 * Fetch the app's export file and paint the panel into `host`. The host stays
 * hidden when the app has no analysed release or the export is unreachable:
 * a wallet nobody analysed shows no empty box. Resolves to the model or null.
 * `nostr` overrides the dialog's signer and relays, `profiles(pubkeys)` the
 * signer-name lookup (tests).
 */
// A release the panel can show: analysed, or failed with something still read from it.
function hasAnalysis(release) {
  return (release.status || 'ok') === 'ok' || Boolean(release.submodules) || Boolean(release.lockCoverage);
}

// The releases the panel can show, oldest first, as stones for its own version
// row (versionRiver in src/build-verifications.mjs): "android-v2.8.4" reads 2.8.4.
function checkedVersions(app) {
  return (app?.releases || []).filter(r => r.ref && hasAnalysis(r)).map((r) => {
    const name = versionCore(r.ref) || r.ref;
    return { name, key: r.ref, glass: 'plain', prerelease: /alpha|beta|-rc/i.test(name), ...splitVersionName(name), analysedAt: r.analysedAt || null };
  }).sort((a, b) => compareVersionNames(a.name, b.name));
}

/**
 * Paints the panel into [host], above it a row of the releases it can show,
 * opening on the newest. Picking one repaints the panel for that release.
 */
export async function renderDependenciesPanel({ host, appId, platform = 'app', title = '', base = EXPORT_BASE, triageBase = TRIAGE_BASE, liveEvents = liveTriageEvents, fetchImpl = globalThis.fetch, nostr = undefined, profiles = undefined }) {
  if (!host || !appId) return null;
  // the release the reader picked; null shows the newest that worked
  let selected = null;
  let ready = false;
  // Statements are signed with a Nostr extension: without one, no row offers
  // to write or edit one. Extensions inject late, so this repaints once found.
  let canSign = false;
  (nostr || browserNostr()).waitExtension().then((found) => {
    if (!found) return;
    canSign = true;
    if (ready && model) paint();
  }, () => {});
  let app = null;
  let published = null;
  let triage = null;
  let signals = null;
  let upstream = null;
  let apk = null;
  try {
    app = appForListing(await loadApp(appId, { base, fetchImpl }), appId, platform);
    if (app) {
      // The app file carries its advisories' signals and names the other
      // files it has; an older export's does neither, and the page asks.
      const ids = [app.appId, appId];
      [published, signals, upstream, apk] = await Promise.all([
        loadTriage({ triageBase, fetchImpl }),
        app.signals !== undefined ? app.signals : loadSignals({ base, fetchImpl }),
        loadUpstream(idsWith(app, 'upstream', ids), { base, fetchImpl }),
        loadApk(idsWith(app, 'apk', ids), { base, fetchImpl }),
      ]);
      triage = triageForApp(app, published);
    }
  } catch (error) {
    console.warn('Dependencies panel: export not reachable', error);
    return null;
  }
  const analysisId = app?.appId || appId;
  let model = null;
  // the panel is painted into body; the version row above it stays
  const body = el('div', { className: 'dp-body' });

  // Repainted after a statement is published, with the statement merged in,
  // and when the relay has statements the site build did not see.
  const lists = { trusted: published?.trusted || [], maintainers: published?.maintainers || {} };
  // whether the reader opened the advisories and tree; kept across repaints and version picks
  let expanded = false;
  const paint = (extra = {}) => {
    if (extra.showAll) expanded = true;
    model = panelModel(app, { release: selected, selectedVersion: selected, triage, signals, upstream, apk, platform, appId });
    if (!model) return null;
    body.replaceChildren(panelElement(model, { appId: analysisId, wallet: title || analysisId, base, fetchImpl, onJudge: canSign ? onJudge : null, trusted: lists.trusted, triageFailed: Boolean(published?.failed), expanded, onToggle: (open) => { expanded = open; }, ...extra }));
    nameSigners(body, profiles === undefined ? defaultProfiles : profiles);
    return model;
  };
  async function onJudge(advisory, edit = null) {
    openTriageDialog({
      advisory,
      edit,
      appId: analysisId,
      release: model?.ref || null,
      rows: model?.allAdvisories || [],
      triage,
      trusted: lists.trusted,
      maintainers: lists.maintainers,
      ...(nostr ? { nostr } : {}),
      onPublished: (statement, summary) => {
        triage = withStatement(triage, statement, { appId: analysisId, trusted: lists.trusted, maintainers: lists.maintainers });
        paint({ flash: publishedFlash(statement, summary), freshId: statement.id, showAll: true });
        (host.querySelector('.dp-row--fresh') || host.querySelector('.dp-flash'))?.scrollIntoView?.({ block: 'center' });
      },
      onDeleted: (statement, summary) => {
        // every version of that subject by that author: an earlier one still in the page's list must not come back
        triage = triage ? { ...triage, statements: triage.statements.filter(s => !(s.pubkey === statement.pubkey && s.d === statement.d)) } : triage;
        paint({ flash: `Your statement on ${statement.vulns[0]} is deleted (${summary.text}): gone from this page and, once the relay has the request, from every wallet page.`, showAll: true });
        host.querySelector('.dp-flash')?.scrollIntoView?.({ block: 'center' });
      },
    });
  }

  ready = true;
  if (!paint()) {
    host.hidden = true;
    return null;
  }
  const versions = withoutSupersededPrereleases(checkedVersions(app), model.ref);
  const keys = new Set(versions.map(v => v.key));
  const river = versionRiver(versions, model.ref, {
    caption: 'Every checked version',
    withPips: false,
    titleOf: v => `Checked release ${v.key}${v.analysedAt ? `, on ${dateOf(v.analysedAt)}` : ''}`,
  });
  const scroller = river.querySelector('.bv-river');
  river.addEventListener('click', (event) => {
    const stoneEl = event.target.closest('.bv-stone[data-version-key]');
    const key = stoneEl?.dataset.versionKey;
    if (!keys.has(key) || key === model?.ref) return;
    scroller.querySelectorAll('.bv-stone').forEach(s => s.setAttribute('aria-pressed', String(s === stoneEl)));
    centerStone(scroller, stoneEl);
    selected = key;
    paint();
  });
  host.replaceChildren(...(versions.length ? [river] : []), body);
  host.hidden = false;
  const step = host.closest('.dependencies-step');
  if (step) step.hidden = false;
  // Scrolled to the picked release once the step is shown: a hidden one has no width
  // to scroll. Without layout yet, on the next frame.
  const pressed = scroller.querySelector('.bv-stone[aria-pressed="true"]');
  if (pressed) {
    if (scroller.clientWidth > 0 || typeof requestAnimationFrame !== 'function') centerStone(scroller, pressed, { smooth: false });
    else requestAnimationFrame(() => centerStone(scroller, pressed, { smooth: false }));
  }
  // The relay's statements, after the first paint: a statement made since the
  // last site build shows now, a deleted one goes. A dialog the reader has open
  // keeps working on the rows it was opened from.
  if (app?.releases?.some(r => r.advisories?.length)) {
    const events = await liveEvents({ authors: triageAuthors(lists) });
    const merged = triageForApp(app, mergeLiveTriage(published, events));
    const ids = (t) => JSON.stringify((t?.statements || []).map(st => st.id).sort());
    if (ids(merged) !== ids(triage)) {
      triage = merged;
      paint();
    }
  }
  return model;
}
