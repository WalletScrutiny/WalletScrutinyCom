// Test 10: OSV.dev lookup of the resolved dependencies, against a stubbed
// fetch. Nothing here talks to the network.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { affectedRanges, compareVersions, nvdMatch, nativeSource, releaseLine, laterOnLine, laterRelease, fixCommits, upstreamVerdict,
  buildQueries, queryName, berryResolution, checkVulnerabilities, clearAdvisoryCache, cvss3BaseScore, severityOf, uncheckableReason, scopeOfRows,
} from '../plugins/osv.mjs';
import { initDatabase, saveVulnerabilities, getVulnerabilities, getBackportedAdvisories } from '../ddbbUtils.mjs';

const quiet = async (fn) => {
  const log = console.log;
  console.log = () => {};
  try { return await fn(); } finally { console.log = log; }
};

const entry = (ecosystem, name, version, extra = {}) => ({
  ecosystem, lockfile: 'lock', name, version, resolved: '', integrity: '', direct: true, dev: false, tier: 'version-pinned', ...extra,
});

/**
 * fetch stub: `vulnsByQuery` maps "<OSV ecosystem>/<name>@<version>" to advisory
 * ids, `advisories` maps an id to its record, `nvd` a CPE match string to
 * NVD's CVEs, `vendorCves` an NVD source to the CVEs it published and
 * `cveRecords` an id to its CVE Program record. Records every request.
 */
function stubFetch({ vulnsByQuery = {}, advisories = {}, nvd = {}, vendorCves = {}, cveRecords = {}, pageSize = Infinity, failBatch = false } = {}) {
  const calls = [];
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
    if (url.endsWith('/querybatch')) {
      if (failBatch) return json({}, 503);
      const { queries } = JSON.parse(options.body);
      return json({
        results: queries.map(q => {
          const ids = vulnsByQuery[q.commit ? `commit/${q.commit}` : `${q.package.ecosystem}/${q.package.name}@${q.version}`] || [];
          const start = q.page_token ? Number(q.page_token) : 0;
          const page = ids.slice(start, start + pageSize);
          return {
            ...(page.length ? { vulns: page.map(id => ({ id, modified: '2026-01-01T00:00:00Z' })) } : {}),
            ...(start + pageSize < ids.length ? { next_page_token: String(start + pageSize) } : {}),
          };
        }),
      });
    }
    if (url.startsWith('https://services.nvd.nist.gov/')) {
      const params = new URL(url).searchParams;
      // a vendor no test names has published CVEs, none of them an advisory: NVD answers an unknown source with nothing
      const cves = (params.has('sourceIdentifier') ? vendorCves[params.get('sourceIdentifier')] ?? [{ id: 'CVE-2000-0001', vulnStatus: 'Rejected' }]
        : nvd[params.get('virtualMatchString')]) || [];
      return json({ totalResults: cves.length, vulnerabilities: cves.map(cve => ({ cve })) });
    }
    if (url.startsWith('https://cveawg.mitre.org/')) {
      const record = cveRecords[decodeURIComponent(url.split('/cve/')[1])];
      return record ? json(record) : json({}, 404);
    }
    const id = decodeURIComponent(url.split('/vulns/')[1]);
    return advisories[id] ? json(advisories[id]) : json({}, 404);
  };
  return { fetchImpl, calls };
}

beforeEach(() => clearAdvisoryCache());

test('scopeOfRows takes the widest placement among a package version\'s rows', () => {
  assert.equal(scopeOfRows([{ scope: 'tests' }, { scope: 'app' }]), 'app');
  assert.equal(scopeOfRows([{ scope: 'tests' }, { scope: 'build' }]), 'build');
  assert.equal(scopeOfRows([{ scope: 'tests' }]), 'tests');
  assert.equal(scopeOfRows([{ dev: false }]), 'app', 'rows without scope fall back to the dev flag');
  assert.equal(scopeOfRows([{ dev: true }, { scope: null }]), 'build');
  assert.equal(scopeOfRows([{ dev: null }]), null);
});

test('only exact registry versions are looked up', () => {
  assert.equal(uncheckableReason(entry('npm', 'a', '1.2.3', { resolved: 'https://registry.npmjs.org/a/-/a-1.2.3.tgz' })), null);
  assert.equal(uncheckableReason(entry('npm', 'a', '^1.2.0', { tier: 'floating' })), 'floating');
  assert.equal(uncheckableReason(entry('npm', 'a', '1.0.0', { resolved: 'git+https://github.com/x/a.git#abc' })), 'git-or-path');
  assert.equal(uncheckableReason(entry('npm', 'a', '1.0.0', { resolved: 'https://example.com/a.tgz' })), 'git-or-path');
  assert.equal(uncheckableReason(entry('gradle', 'g:a', '', { tier: 'unversioned' })), 'unversioned');
  assert.equal(uncheckableReason(entry('cargo', 'c', '0.1.0', { tier: 'source-ref-pinned', resolved: 'git+https://x' })), 'source-ref-pinned');
  assert.equal(uncheckableReason(entry('cargo', 'c', '0.1.0', { resolved: 'registry+https://github.com/rust-lang/crates.io-index' })), null);
  assert.equal(uncheckableReason(entry('pip', 'requests', '>=2.0')), 'no-exact-version');
  // a hosted Dart package names its registry; one from another server is not pub.dev's package of that name
  assert.equal(uncheckableReason(entry('pub', 'http', '0.13.0', { resolved: 'https://pub.dev' })), null);
  assert.equal(uncheckableReason(entry('pub', 'http', '0.13.0', { resolved: 'https://pub.dartlang.org' })), null);
  assert.equal(uncheckableReason(entry('pub', 'http', '0.13.0', { resolved: 'https://pub.example.com' })), 'git-or-path');
  assert.equal(uncheckableReason(entry('pub', 'http', 'any', { resolved: 'https://pub.dev' })), 'no-exact-version');
  // yarn berry: the workspace itself is no registry package (MetaMask's root is named "metamask", a name OSV lists as malware)
  assert.equal(uncheckableReason(entry('npm', 'metamask', '0.0.0-use.local', { resolved: 'metamask@workspace:.' })), 'git-or-path');
  assert.equal(uncheckableReason(entry('npm', 'a', '1.0.0', { resolved: 'a@npm:1.0.0' })), null);
});

test('a yarn alias is looked up as the package it really installs', () => {
  const fs = entry('npm', 'fs', '1.2.1', { resolved: '@favware/skip-dependency@npm:1.2.1' });
  assert.deepEqual(berryResolution(fs.resolved), { ident: '@favware/skip-dependency', ref: 'npm:1.2.1' });
  assert.equal(queryName(fs), '@favware/skip-dependency', 'not the npm package "fs", which OSV lists as malware');
  assert.equal(queryName(entry('npm', 'a', '1.0.0', { resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz' })), 'a');
  // the reverse: a malicious package under a friendly alias is still looked up as itself
  assert.equal(queryName(entry('npm', 'friendlyService', '0.0.2', { resolved: 'fs@npm:0.0.2' })), 'fs', 'yarn berry');
  assert.equal(queryName(entry('npm', 'friendlyService', '0.0.2', { resolved: 'https://registry.yarnpkg.com/fs/-/fs-0.0.2.tgz#abc' })), 'fs', 'yarn v1');
  assert.equal(queryName(entry('npm', 'x', '1.0.0', { resolved: 'https://registry.yarnpkg.com/@babel/core/-/core-1.0.0.tgz' })), '@babel/core');
  assert.equal(queryName(entry('npm', 'x', '1.0.0', { resolved: 'https://registry.npmjs.org/@babel%2fcore/-/core-1.0.0.tgz' })), '@babel/core');
  const { queries } = buildQueries([{ entries: [fs] }]);
  assert.deepEqual(queries.map(q => q.name), ['@favware/skip-dependency']);
});

test('queries are deduplicated across lockfiles and ecosystems map to OSV names', () => {
  const { queries, skipped } = buildQueries([
    { entries: [entry('npm', 'a', '1.0.0'), entry('npm', 'a', '1.0.0', { lockfile: 'sub/package-lock.json', direct: false })] },
    { entries: [entry('gradle', 'g:a', '2.0'), entry('pip', 'x', '~=1.0', { tier: 'floating' })] },
  ]);
  assert.equal(queries.length, 2);
  assert.equal(queries[0].rows.length, 2);
  assert.deepEqual(skipped, { floating: 1 });
});

test('findings across ecosystems, aliases folded, severity from GHSA, CVSS and MAL', async () => {
  const { fetchImpl, calls } = stubFetch({
    vulnsByQuery: {
      'npm/lodash@4.17.15': ['GHSA-p6mc-m468-83gw'],
      'Maven/com.squareup.okhttp3:okhttp@3.12.0': ['GHSA-okhttp'],
      'crates.io/smallvec@1.6.0': ['RUSTSEC-2021-0003', 'GHSA-43w2-9j62-hq99'],
      'PyPI/evil@1.0.0': ['MAL-2024-1'],
    },
    advisories: {
      'GHSA-p6mc-m468-83gw': {
        id: 'GHSA-p6mc-m468-83gw', aliases: ['CVE-2020-8203'], summary: 'Prototype Pollution in lodash',
        database_specific: { severity: 'HIGH' },
        affected: [
          { package: { ecosystem: 'npm', name: 'lodash' }, ranges: [{ events: [{ introduced: '3.7.0' }, { fixed: '4.17.19' }] }] },
          { package: { ecosystem: 'npm', name: 'lodash-es' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '4.17.20' }] }] },
        ],
      },
      'GHSA-okhttp': { id: 'GHSA-okhttp', database_specific: { severity: 'MODERATE' }, affected: [] },
      // the RUSTSEC record has only a vector, its GHSA alias has the label: one finding
      'RUSTSEC-2021-0003': {
        id: 'RUSTSEC-2021-0003', aliases: ['CVE-2021-25900', 'GHSA-43w2-9j62-hq99'],
        severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }],
      },
      'GHSA-43w2-9j62-hq99': { id: 'GHSA-43w2-9j62-hq99', aliases: ['CVE-2021-25900', 'RUSTSEC-2021-0003'], database_specific: { severity: 'CRITICAL' } },
      'MAL-2024-1': { id: 'MAL-2024-1', summary: 'Malicious code in evil (PyPI)' },
    },
  });
  const result = await quiet(() => checkVulnerabilities([
    { entries: [entry('npm', 'lodash', '4.17.15', { direct: false, dev: true }), entry('npm', 'left-pad', '1.3.0')] },
    { entries: [entry('gradle', 'com.squareup.okhttp3:okhttp', '3.12.0')] },
    { entries: [entry('cargo', 'smallvec', '1.6.0')] },
    { entries: [entry('pip', 'evil', '1.0.0')] },
  ], { fetchImpl }));

  assert.equal(result.checked, 5);
  assert.deepEqual(result.findings.map(f => [f.severity, f.name, f.id]), [
    ['malicious', 'evil', 'MAL-2024-1'],
    ['critical', 'smallvec', 'GHSA-43w2-9j62-hq99'],
    ['high', 'lodash', 'GHSA-p6mc-m468-83gw'],
    ['moderate', 'com.squareup.okhttp3:okhttp', 'GHSA-okhttp'],
  ]);
  const lodash = result.findings.find(f => f.name === 'lodash');
  assert.deepEqual(lodash.fixed, ['4.17.19']); // lodash-es' fix is not lodash's
  assert.deepEqual(lodash.affected, ['>= 3.7.0, < 4.17.19']);
  assert.equal(result.findings.find(f => f.name === 'evil').affected, null);
  assert.equal(lodash.direct, false);
  assert.equal(lodash.dev, true);
  assert.equal(calls.filter(c => c.url.endsWith('/querybatch')).length, 1);
});

test('large inputs are split into 1000-query batches and paged results are followed', async () => {
  const entries = Array.from({ length: 2500 }, (_, i) => entry('npm', `p${i}`, '1.0.0'));
  const { fetchImpl, calls } = stubFetch({
    vulnsByQuery: { 'npm/p2499@1.0.0': ['A-1', 'A-2', 'A-3'] },
    advisories: Object.fromEntries(['A-1', 'A-2', 'A-3'].map(id => [id, { id, database_specific: { severity: 'LOW' } }])),
    pageSize: 2,
  });
  const result = await quiet(() => checkVulnerabilities([{ entries }], { fetchImpl }));
  const batches = calls.filter(c => c.url.endsWith('/querybatch'));
  assert.deepEqual(batches.map(b => b.body.queries.length), [1000, 1000, 500, 1]);
  assert.equal(batches[3].body.queries[0].page_token, '2');
  assert.deepEqual(result.findings.map(f => f.id).sort(), ['A-1', 'A-2', 'A-3']);
});

test('advisory details are fetched once per process', async () => {
  const stub = stubFetch({ vulnsByQuery: { 'npm/a@1.0.0': ['X-1'] }, advisories: { 'X-1': { id: 'X-1' } } });
  await quiet(() => checkVulnerabilities([{ entries: [entry('npm', 'a', '1.0.0')] }], { fetchImpl: stub.fetchImpl }));
  await quiet(() => checkVulnerabilities([{ entries: [entry('npm', 'a', '1.0.0')] }], { fetchImpl: stub.fetchImpl }));
  assert.equal(stub.calls.filter(c => c.url.includes('/vulns/')).length, 1);
});

test('an unreachable OSV is no result, not a clean one', async () => {
  const { fetchImpl } = stubFetch({ failBatch: true });
  const result = await quiet(() => checkVulnerabilities([{ entries: [entry('npm', 'a', '1.0.0')] }], { fetchImpl }));
  assert.equal(result, null);
});

test('nothing checkable needs no request', async () => {
  const { fetchImpl, calls } = stubFetch();
  const result = await quiet(() => checkVulnerabilities([{ entries: [entry('npm', 'a', '^1', { tier: 'floating' })] }], { fetchImpl }));
  assert.deepEqual(result, { checked: 0, skipped: { floating: 1 }, findings: [], backported: [] });
  assert.equal(calls.length, 0);
});

test('CVSS 3 base scores and ratings', () => {
  assert.equal(cvss3BaseScore('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'), 9.8);
  assert.equal(cvss3BaseScore('CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:H/A:H'), 7.4);
  assert.equal(cvss3BaseScore('CVSS:3.0/AV:N/AC:L/PR:L/UI:N/S:C/C:L/I:L/A:N'), 6.4);
  assert.equal(cvss3BaseScore('CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N'), null);
  assert.equal(severityOf({ id: 'X', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:L/AC:H/PR:H/UI:R/S:U/C:L/I:N/A:N' }] }), 'low');
  assert.equal(severityOf({ id: 'X', database_specific: { severity: 'MEDIUM' } }), 'moderate');
  assert.equal(severityOf({ id: 'X' }), 'unknown');
});

test('findings are stored per release and replaced on re-analysis', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osv-db-'));
  const db = initDatabase(path.join(dir, 'test.db'));
  const finding = {
    ecosystem: 'npm', name: 'lodash', version: '4.17.15', id: 'GHSA-p6mc-m468-83gw', aliases: ['CVE-2020-8203'],
    severity: 'high', summary: 'Prototype Pollution', fixed: ['4.17.19'], affected: ['>= 3.7.0, < 4.17.19'], direct: true, dev: false,
  };
  assert.equal(saveVulnerabilities(db, 'app', '1.0', { findings: [finding, { ...finding, id: 'MAL-1', severity: 'malicious', aliases: [], affected: null }] }), 2);
  assert.deepEqual(getVulnerabilities(db, 'app', '1.0').map(r => [r.vuln_id, r.severity, r.fixed, r.aliases, r.affected]), [
    ['MAL-1', 'malicious', '4.17.19', '', null],
    ['GHSA-p6mc-m468-83gw', 'high', '4.17.19', 'CVE-2020-8203', '[">= 3.7.0, < 4.17.19"]'],
  ]);
  saveVulnerabilities(db, 'app', '1.0', { findings: [] });
  assert.equal(getVulnerabilities(db, 'app', '1.0').length, 0);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('affectedRanges: one string per range, introduced 0 is no lower bound, git ranges left out', () => {
  const q = { ecosystem: 'npm', name: 'lib' };
  const range = (...events) => ({ type: 'SEMVER', events });
  const advisory = { affected: [
    { package: { ecosystem: 'npm', name: 'lib' }, ranges: [
      range({ introduced: '0' }, { fixed: '0.5.1' }),
      range({ introduced: '1.0.0' }, { fixed: '1.2.3' }, { introduced: '2.0.0' }, { last_affected: '2.1.0' }),
      range({ introduced: '3.0.0' }),
      { type: 'GIT', events: [{ introduced: 'abc' }, { fixed: 'def' }] },
    ] },
    { package: { ecosystem: 'npm', name: 'other' }, ranges: [range({ introduced: '0' }, { fixed: '9.9.9' })] },
  ] };
  assert.deepEqual(affectedRanges(advisory, q), ['< 0.5.1', '>= 1.0.0, < 1.2.3', '>= 2.0.0, <= 2.1.0', '>= 3.0.0']);
  assert.deepEqual(affectedRanges({ affected: [{ package: { ecosystem: 'npm', name: 'lib' }, ranges: [range({ introduced: '0' })] }] }, q), ['all versions']);
  assert.equal(affectedRanges({ affected: [] }, q), null);
});

// An NVD CVE whose configuration lists `matches` (criteria, vulnerable, range).
const nvdCve = (id, matches, vector = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H') => ({
  id,
  vulnStatus: 'Analyzed',
  descriptions: [{ lang: 'en', value: `${id} description` }],
  metrics: { cvssMetricV31: [{ cvssData: { vectorString: vector } }] },
  configurations: [{ nodes: [{ cpeMatch: matches }] }],
});

test('native libraries are named by their upstream source', () => {
  assert.deepEqual(nativeSource(entry('native', 'openssl', '3.0.7')),
    { repo: 'https://github.com/openssl/openssl', tag: 'openssl-3.0.7', cpe: 'openssl:openssl', version: '3.0.7' });
  assert.equal(nativeSource(entry('native', 'libffi', 'v3.4.8')).tag, 'v3.4.8', 'a recipe\'s v prefix is not doubled');
  assert.equal(nativeSource(entry('native', 'libffi', 'v3.4.8')).version, '3.4.8');
  assert.deepEqual(nativeSource(entry('native', 'libzbar', 'BB05EC54EEC57F8397CB13FB9161372A281A1219')),
    { repo: 'https://github.com/mchehab/zbar', commit: 'bb05ec54eec57f8397cb13fb9161372a281a1219' });
  assert.deepEqual(nativeSource(entry('native', 'ffmpeg_qt', '7.1.5')),
    { repo: 'https://github.com/ffmpeg/ffmpeg', tag: 'n7.1.5', cpe: 'ffmpeg:ffmpeg', version: '7.1.5' }, 'Qt\'s FFmpeg is FFmpeg');
  assert.equal(nativeSource(entry('pip', 'openssl', '3.0.7')), null);
  assert.equal(uncheckableReason(entry('native', 'openssl', '3.0.7')), null);
  assert.equal(uncheckableReason(entry('p4a', 'openssl', '3.0.7')), null, 'rows stored before the rename are checked too');
  assert.equal(uncheckableReason(entry('native', 'android', '1.0')), 'no-upstream');
  assert.equal(uncheckableReason(entry('native', 'openssl', '', { tier: 'unversioned' })), 'unversioned');
});

test('NVD matches: only where the product itself is vulnerable, in range', () => {
  const cpe = 'openssl:openssl';
  const crit = v => `cpe:2.3:a:openssl:openssl:${v}:*:*:*:*:*:*:*`;
  assert.deepEqual(nvdMatch({ criteria: crit('*'), vulnerable: true, versionStartIncluding: '3.0.0', versionEndExcluding: '3.0.8' }, cpe, '3.0.7'),
    [{ introduced: '3.0.0' }, { fixed: '3.0.8' }]);
  assert.equal(nvdMatch({ criteria: crit('*'), vulnerable: true, versionStartIncluding: '3.0.0', versionEndExcluding: '3.0.8' }, cpe, '3.0.8'), null);
  assert.equal(nvdMatch({ criteria: crit('1.1.1'), vulnerable: false }, cpe, '1.1.1'), null, 'OpenSSL as the platform an httpd runs on');
  assert.deepEqual(nvdMatch({ criteria: crit('3.0.7'), vulnerable: true }, cpe, '3.0.7'), [{ introduced: '3.0.7' }, { last_affected: '3.0.7' }]);
  assert.equal(nvdMatch({ criteria: 'cpe:2.3:a:openssl:openssl:3.0.7:beta1:*:*:*:*:*:*', vulnerable: true }, cpe, '3.0.7'), null);
  assert.equal(nvdMatch({ criteria: 'cpe:2.3:a:apache:http_server:*:*:*:*:*:*:*:*', vulnerable: true }, cpe, '3.0.7'), null);
  assert.equal(compareVersions('1.1.1w', '1.1.1'), 1);
  assert.equal(compareVersions('6.10.2', '6.9.0'), 1);
  assert.equal(compareVersions('3.50.0', '3.50.0'), 0);
});

test('native libraries: OSV.dev by repository and tag or commit, NVD by product, one finding per CVE', async () => {
  const osvRecord = { id: 'CVE-2023-0286', summary: 'X.400 type confusion', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:N/A:H' }],
    affected: [{ ranges: [{ type: 'GIT', repo: 'https://github.com/openssl/openssl', events: [{ introduced: '0' }, { fixed: 'abc' }] }] }] };
  const zbar = { id: 'CVE-2026-121942', summary: 'zbar overflow', affected: [] };
  const opensslRange = { criteria: 'cpe:2.3:a:openssl:openssl:*:*:*:*:*:*:*:*', vulnerable: true, versionStartIncluding: '3.0.0', versionEndExcluding: '3.0.8' };
  const { fetchImpl, calls } = stubFetch({
    vulnsByQuery: {
      'GIT/https://github.com/openssl/openssl@openssl-3.0.7': ['CVE-2023-0286'],
      'commit/bb05ec54eec57f8397cb13fb9161372a281a1219': ['CVE-2026-121942'],
    },
    advisories: { 'CVE-2023-0286': osvRecord, 'CVE-2026-121942': zbar },
    nvd: {
      'cpe:2.3:a:openssl:openssl:3.0.7': [
        nvdCve('CVE-2023-0286', [opensslRange]), // OSV.dev has it too
        nvdCve('CVE-2023-0464', [opensslRange]),
        nvdCve('CVE-2019-0190', [{ criteria: 'cpe:2.3:a:openssl:openssl:3.0.7:*:*:*:*:*:*:*', vulnerable: false }]),
      ],
      'cpe:2.3:a:qt:qt:6.4.0': [nvdCve('CVE-2023-24607', [{ criteria: 'cpe:2.3:a:qt:qt:*:*:*:*:*:*:*:*', vulnerable: true, versionStartIncluding: '6.0.0', versionEndExcluding: '6.4.3' }])],
    },
  });
  const result = await quiet(() => checkVulnerabilities([{ entries: [
    entry('native', 'openssl', '3.0.7'),
    entry('native', 'qt6', '6.4.0'),
    entry('native', 'libzbar', 'bb05ec54eec57f8397cb13fb9161372a281a1219'),
    entry('native', 'android', '1.0'),
  ] }], { fetchImpl, nvdIntervalMs: 0, git: null }));

  assert.deepEqual(result.skipped, { 'no-upstream': 1 });
  assert.equal(result.checked, 3);
  const batch = calls.find(c => c.url.endsWith('/querybatch')).body.queries;
  assert.deepEqual(batch.map(q => q.commit ?? `${q.package.ecosystem} ${q.package.name} ${q.version}`), [
    'GIT https://github.com/openssl/openssl openssl-3.0.7',
    'GIT https://github.com/qt/qtbase v6.4.0',
    'bb05ec54eec57f8397cb13fb9161372a281a1219',
  ]);
  assert.equal(calls.filter(c => c.url.includes('virtualMatchString')).length, 2, 'a commit has no NVD version');
  assert.deepEqual(calls.filter(c => c.url.includes('sourceIdentifier')).map(c => new URL(c.url).searchParams.get('sourceIdentifier')),
    ['openssl-security@openssl.org', 'a59d8014-47c4-4630-ab43-e1b13cbe58e3'], 'the vendors of OpenSSL and Qt are asked for their CVEs');
  const ids = result.findings.map(f => `${f.name} ${f.id}`).sort();
  assert.deepEqual(ids, ['libzbar CVE-2026-121942', 'openssl CVE-2023-0286', 'openssl CVE-2023-0464', 'qt6 CVE-2023-24607']);
  const qt = result.findings.find(f => f.name === 'qt6');
  assert.equal(qt.ecosystem, 'native');
  assert.equal(qt.severity, 'critical');
  assert.deepEqual(qt.fixed, ['6.4.3']);
  assert.deepEqual(qt.affected, ['>= 6.0.0, < 6.4.3']);
  assert.equal(qt.summary, 'CVE-2023-24607 description');
  const listedBy = Object.fromEntries(result.findings.map(f => [`${f.name} ${f.id}`, f.listedBy]));
  assert.deepEqual(listedBy, {
    'openssl CVE-2023-0286': ['osv', 'nvd'], // folded: the union of both
    'openssl CVE-2023-0464': ['nvd'],
    'qt6 CVE-2023-24607': ['nvd'],
    'libzbar CVE-2026-121942': ['osv'],
  });
});

test('an unreachable NVD keeps the OSV.dev findings and marks the native rows', async () => {
  const stub = stubFetch({
    vulnsByQuery: { 'npm/lodash@4.17.15': ['GHSA-lodash'], 'GIT/https://github.com/openssl/openssl@openssl-3.0.7': ['CVE-2023-0286'] },
    advisories: {
      'GHSA-lodash': { id: 'GHSA-lodash', database_specific: { severity: 'HIGH' }, affected: [] },
      'CVE-2023-0286': { id: 'CVE-2023-0286', database_specific: { severity: 'HIGH' }, affected: [] },
    },
  });
  const fetchImpl = async (url, options) => (url.includes('nvd.nist.gov') ? { ok: false, status: 503, json: async () => ({}) } : stub.fetchImpl(url, options));
  const result = await quiet(() => checkVulnerabilities([{ entries: [
    entry('npm', 'lodash', '4.17.15'), entry('native', 'openssl', '3.0.7'), entry('native', 'hostpython3', '3.11.5'),
  ] }], { fetchImpl, nvdIntervalMs: 0, git: null }));
  assert.deepEqual(result.findings.map(f => f.id).sort(), ['CVE-2023-0286', 'GHSA-lodash'], 'what OSV.dev found stays');
  assert.deepEqual(result.findings.map(f => f.listedBy), [['osv'], ['osv']]);
  assert.deepEqual(result.skipped, { 'nvd-unavailable': 2 });
  assert.deepEqual(result.nvdUnavailable.map(p => p.name), ['openssl', 'hostpython3']);
  assert.equal(result.checked, 3);
});

/* ---------------------------- vendor CVE records ---------------------------- */

const QT_SOURCE = 'a59d8014-47c4-4630-ab43-e1b13cbe58e3';
const PSF_SOURCE = 'cna@python.org';
const listedCve = (id, vulnStatus = 'Awaiting Analysis') => ({ id, vulnStatus, lastModified: '2026-11-12T10:00:00.000' });
const cveRecord = (product, versions, extra = {}) => ({ containers: { cna: {
  title: `${extra.id || 'a'} title`, descriptions: [{ lang: 'en', value: 'a description' }],
  affected: [{ product, defaultStatus: 'unaffected', versions, ...(extra.modules ? { modules: extra.modules } : {}) }],
  metrics: extra.metrics || [{ cvssV4_0: { baseSeverity: 'HIGH' } }],
} } });
const affectedRange = (version, lessThan) => ({ version, lessThan, status: 'affected' });
// a directory of its own per test: a record read once is not asked for again
const stores = [];
const newStore = () => stores[stores.push(fs.mkdtempSync(path.join(os.tmpdir(), 'osv-cve-records-'))) - 1];
process.on('exit', () => stores.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

test('a vendor\'s CVE records add the advisories NVD has not analysed, and fold into the ones it has', async () => {
  const pythonRange = { criteria: 'cpe:2.3:a:python:python:*:*:*:*:*:*:*:*', vulnerable: true, versionEndExcluding: '3.13.13' };
  const { fetchImpl, calls } = stubFetch({
    vulnsByQuery: { 'GIT/https://github.com/python/cpython@v3.11.15': ['PSF-2026-1'] },
    advisories: { 'PSF-2026-1': { id: 'PSF-2026-1', aliases: ['CVE-2026-10'], summary: 'tarfile', affected: [] } },
    nvd: { 'cpe:2.3:a:python:python:3.11.15': [nvdCve('CVE-2026-10', [pythonRange])] },
    vendorCves: {
      [QT_SOURCE]: [listedCve('CVE-2026-20'), listedCve('CVE-2026-21'), listedCve('CVE-2026-22', 'Rejected'), listedCve('CVE-2026-23'), listedCve('CVE-2026-24')],
      [PSF_SOURCE]: [listedCve('CVE-2026-10', 'Analyzed'), listedCve('CVE-2026-11')],
    },
    cveRecords: {
      'CVE-2026-20': cveRecord('Qt', [affectedRange('6.9.0', '6.11.3')], { id: 'CVE-2026-20', modules: ['qtbase'] }),
      'CVE-2026-21': cveRecord('Qt', [affectedRange('6.9.0', '6.10.1')], { id: 'CVE-2026-21' }), // fixed before the shipped version
      'CVE-2026-23': cveRecord('Qt for MCUs', [affectedRange('0', '9.0')], { id: 'CVE-2026-23' }),
      // CVE-2026-24: NVD lists it, the CVE Program has no record
      'CVE-2026-10': cveRecord('CPython', [affectedRange('0', '3.10.21'), affectedRange('3.11.0', '3.11.16')], { id: 'CVE-2026-10' }),
      'CVE-2026-11': cveRecord('CPython', [affectedRange('0', '3.13.15')], { id: 'CVE-2026-11', metrics: [] }),
    },
  });
  const entries = [entry('native', 'qt6', '6.10.2'), entry('native', 'python3', '3.11.15'), entry('native', 'hostpython3', '3.11.15'), entry('native', 'sqlite3', '3.50.0')];
  const result = await quiet(() => checkVulnerabilities([{ entries }], { fetchImpl, nvdIntervalMs: 0, git: null, cveRecordsDir: newStore() }));
  assert.deepEqual(result.nvdUnavailable, []);
  const of = name => result.findings.filter(f => f.name === name).map(f => f.id).sort();
  assert.deepEqual(of('qt6'), ['CVE-2026-20'], 'only the record that names 6.10.2 of Qt itself');
  assert.deepEqual(of('python3'), ['CVE-2026-10', 'CVE-2026-11']);
  assert.deepEqual(of('hostpython3'), ['CVE-2026-10', 'CVE-2026-11'], 'the same records under the other row name');
  const qt = result.findings.find(f => f.name === 'qt6');
  assert.deepEqual([qt.listedBy, qt.severity, qt.fixed, qt.affected, qt.summary], [['vendor'], 'high', ['6.11.3'], ['>= 6.9.0, < 6.11.3'], 'qtbase: CVE-2026-20 title']);
  const folded = result.findings.find(f => f.name === 'python3' && f.id === 'CVE-2026-10');
  assert.deepEqual(folded.listedBy, ['osv', 'nvd', 'vendor'], 'one finding for the three records of the CVE');
  assert.deepEqual(folded.aliases, ['PSF-2026-1'], 'kept under NVD\'s more severe record, still known by OSV.dev\'s id');
  assert.deepEqual(folded.fixed, ['3.13.13', '3.11.16'], 'the vendor names the fix on the shipped line');
  assert.deepEqual(result.findings.find(f => f.name === 'python3' && f.id === 'CVE-2026-11').listedBy, ['vendor']);
  const records = calls.filter(c => c.url.includes('cveawg.mitre.org')).map(c => c.url.split('/cve/')[1]).sort();
  assert.deepEqual(records, ['CVE-2026-10', 'CVE-2026-11', 'CVE-2026-20', 'CVE-2026-21', 'CVE-2026-23', 'CVE-2026-24'], 'each record once, a rejected CVE never');
  assert.equal(calls.filter(c => c.url.includes('sourceIdentifier')).length, 2, 'one list per vendor, none for SQLite: it publishes no CVE records');
});

test('a vendor\'s records that cannot be read mark the row like an unreachable NVD; a row NVD failed for is not asked', async () => {
  const stub = stubFetch({
    vulnsByQuery: { 'GIT/https://github.com/qt/qtbase@v6.10.2': ['CVE-2026-30'] },
    advisories: { 'CVE-2026-30': { id: 'CVE-2026-30', database_specific: { severity: 'HIGH' }, affected: [] } },
    vendorCves: { [QT_SOURCE]: [listedCve('CVE-2026-20')], [PSF_SOURCE]: [listedCve('CVE-2026-11')] },
    cveRecords: { 'CVE-2026-11': cveRecord('CPython', [affectedRange('0', '3.13.15')], { id: 'CVE-2026-11' }) },
  });
  // the CVE Program refuses Qt's record, and NVD the lookup of OpenSSL by product
  const fetchImpl = async (url, options) => (url.endsWith('/cve/CVE-2026-20') || url.includes('openssl%3Aopenssl')
    ? { ok: false, status: 403, json: async () => ({}) } : stub.fetchImpl(url, options));
  const entries = [entry('native', 'qt6', '6.10.2'), entry('native', 'python3', '3.11.15'), entry('native', 'openssl', '3.0.22')];
  const result = await quiet(() => checkVulnerabilities([{ entries }], { fetchImpl, nvdIntervalMs: 0, git: null, cveRecordsDir: newStore() }));
  assert.deepEqual(result.findings.map(f => `${f.name} ${f.id}`).sort(), ['python3 CVE-2026-11', 'qt6 CVE-2026-30'], 'what the others found stays');
  assert.deepEqual(result.nvdUnavailable.map(p => p.name), ['qt6', 'openssl']);
  assert.deepEqual(result.skipped, { 'nvd-unavailable': 2 });
  assert.ok(!stub.calls.some(c => c.url.includes('openssl-security')), 'NVD just failed for OpenSSL: its list of the vendor\'s CVEs is not asked for');
});

test('a vendor NVD lists nothing for was not read: its rows are marked, not cleared', async () => {
  // NVD answers a source identifier it does not know with an empty list
  const { fetchImpl } = stubFetch({ vendorCves: { [QT_SOURCE]: [] } });
  const result = await quiet(() => checkVulnerabilities([{ entries: [entry('native', 'qt6', '6.10.2')] }], { fetchImpl, nvdIntervalMs: 0, git: null, cveRecordsDir: newStore() }));
  assert.deepEqual(result.nvdUnavailable, [{ ecosystem: 'native', name: 'qt6', version: '6.10.2' }]);

  // so the advisories the vendor's records gave an hour ago stay stored, and under one id each
  const db = initDatabase(':memory:');
  const row = (id, aliases, listedBy) => ({ ecosystem: 'native', name: 'python3', version: '3.11.15', id, aliases, severity: 'high', summary: '', fixed: [], listedBy });
  saveVulnerabilities(db, 'app', '1.0', { findings: [row('CVE-2026-3479', ['PSF-2026-13'], ['osv', 'vendor']), row('CVE-2026-9', [], ['vendor'])],
    backported: [{ ...row('CVE-2026-7', ['PSF-2026-7'], ['osv', 'vendor']), repo: CPYTHON, commit: 'b15', tag: 'v3.11.15' }] });
  // the next lookup has OSV.dev alone, which knows the first as PSF-2026-13
  const stored = saveVulnerabilities(db, 'app', '1.0', { findings: [row('PSF-2026-13', ['CVE-2026-3479'], ['osv']), row('PSF-2026-50', [], ['osv'])],
    backported: [{ ...row('PSF-2026-7', ['CVE-2026-7'], ['osv']), repo: CPYTHON, commit: 'b15', tag: 'v3.11.15' }],
    nvdUnavailable: [{ ecosystem: 'native', name: 'python3', version: '3.11.15' }] });
  assert.deepEqual(getVulnerabilities(db, 'app', '1.0').map(v => [v.vuln_id, v.listed_by]), [['CVE-2026-3479', 'osv vendor'], ['CVE-2026-9', 'vendor'], ['PSF-2026-50', null]],
    'not CVE-2026-3479 a second time as PSF-2026-13');
  assert.equal(stored, 3);
  assert.deepEqual(getBackportedAdvisories(db, 'app', '1.0').map(v => v.vuln_id), ['CVE-2026-7']);
});

test('a CVE OSV.dev has no record of is asked for once, not with every release', async () => {
  const pythonRange = { criteria: 'cpe:2.3:a:python:python:*:*:*:*:*:*:*:*', vulnerable: true, versionEndExcluding: '3.13.13' };
  const { fetchImpl, calls } = stubFetch({ nvd: { 'cpe:2.3:a:python:python:3.11.16': [nvdCve('CVE-2026-40', [pythonRange])] } });
  const check = () => quiet(() => checkVulnerabilities([{ entries: [entry('native', 'python3', '3.11.16')] }], { fetchImpl, nvdIntervalMs: 0, git: fakeGit({}), cveRecordsDir: newStore() }));
  assert.deepEqual((await check()).findings.map(f => f.id), ['CVE-2026-40']);
  assert.deepEqual((await check()).findings.map(f => f.id), ['CVE-2026-40']);
  assert.equal(calls.filter(c => c.url.endsWith('/vulns/CVE-2026-40')).length, 1);
});

test('a CVE both sources list shows the fix and the range from whichever record has them', async () => {
  // OSV.dev's git-tag record of a C library lists no fixed version; NVD's does.
  const osvRecord = { id: 'CVE-2025-4517', summary: 'tarfile', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }],
    affected: [{ ranges: [{ type: 'GIT', repo: 'https://github.com/python/cpython', events: [{ introduced: '0' }] }] }] };
  const { fetchImpl } = stubFetch({
    vulnsByQuery: { 'GIT/https://github.com/python/cpython@v3.11.5': ['CVE-2025-4517'] },
    advisories: { 'CVE-2025-4517': osvRecord },
    nvd: { 'cpe:2.3:a:python:python:3.11.5': [nvdCve('CVE-2025-4517',
      [{ criteria: 'cpe:2.3:a:python:python:*:*:*:*:*:*:*:*', vulnerable: true, versionStartIncluding: '3.11.0', versionEndExcluding: '3.11.13' }])] },
  });
  const { findings } = await quiet(() => checkVulnerabilities([{ entries: [entry('native', 'python3', '3.11.5')] }], { fetchImpl, nvdIntervalMs: 0, git: null }));
  assert.equal(findings.length, 1);
  assert.deepEqual(findings[0].fixed, ['3.11.13']);
  assert.deepEqual(findings[0].affected, ['>= 3.11.0, < 3.11.13']);
});

test('saveVulnerabilities keeps the stored rows of a package NVD did not answer for', () => {
  const db = initDatabase(':memory:');
  const finding = (id, extra = {}) => ({ ecosystem: 'native', name: 'openssl', version: '3.0.22', id, aliases: [], severity: 'high', summary: '', fixed: [], ...extra });
  saveVulnerabilities(db, 'app', '1.0', { findings: [finding('CVE-A'), finding('CVE-B'), finding('GHSA-npm', { ecosystem: 'npm', name: 'lodash', version: '4.0.0' })] });
  saveVulnerabilities(db, 'app', '1.0', {
    findings: [finding('CVE-A', { severity: 'critical' })],
    nvdUnavailable: [{ ecosystem: 'native', name: 'openssl', version: '3.0.22' }],
  });
  const rows = getVulnerabilities(db, 'app', '1.0');
  assert.deepEqual(rows.map(r => `${r.vuln_id} ${r.severity}`).sort(), ['CVE-A critical', 'CVE-B high'], 'CVE-B kept, CVE-A refreshed, the npm row follows the lookup');
  saveVulnerabilities(db, 'app', '1.0', { findings: [finding('CVE-A')] });
  assert.deepEqual(getVulnerabilities(db, 'app', '1.0').map(r => r.vuln_id), ['CVE-A'], 'an answered lookup drops what is gone');
});

test('saveVulnerabilities stores who listed a finding; an NVD outage keeps the stored value', () => {
  const db = initDatabase(':memory:');
  const finding = (id, listedBy) => ({ ecosystem: 'native', name: 'python3', version: '3.11.5', id, aliases: [], severity: 'high', summary: '', fixed: [], listedBy });
  const listed = () => Object.fromEntries(getVulnerabilities(db, 'app', '1.0').map(r => [r.vuln_id, r.listed_by]));
  saveVulnerabilities(db, 'app', '1.0', { findings: [finding('CVE-A', ['osv', 'nvd']), finding('CVE-B', ['nvd']), finding('CVE-OLD')] });
  assert.deepEqual(listed(), { 'CVE-A': 'osv nvd', 'CVE-B': 'nvd', 'CVE-OLD': null }, 'a finding without the field stores NULL');
  saveVulnerabilities(db, 'app', '1.0', {
    findings: [finding('CVE-A', ['osv']), finding('CVE-OLD', ['osv']), finding('CVE-NEW', ['osv'])],
    nvdUnavailable: [{ ecosystem: 'native', name: 'python3', version: '3.11.5' }],
  });
  assert.deepEqual(listed(), { 'CVE-A': 'osv nvd', 'CVE-B': 'nvd', 'CVE-OLD': null, 'CVE-NEW': null }, 'stored values stay while NVD is down; a new finding gets no line');
  saveVulnerabilities(db, 'app', '1.0', { findings: [finding('CVE-A', ['osv']), finding('CVE-OLD', ['osv', 'nvd'])] });
  assert.deepEqual(listed(), { 'CVE-A': 'osv', 'CVE-OLD': 'osv nvd' }, 'an answered lookup replaces them');
});

/* ---------------------------- upstream git (1016) --------------------------- */

const CPYTHON = 'https://github.com/python/cpython';
// a fake upstreamGit: commit -> tags that contain it
const fakeGit = (tagsOf) => ({ tagsContaining: async (repo, commit) => (repo === CPYTHON ? new Set(tagsOf[commit] || []) : null) });
const gitRange = (repo, ...fixed) => ({ type: 'GIT', repo, events: [{ introduced: '0' }, ...fixed.map(c => ({ fixed: c }))] });

test('releaseLine and laterOnLine: a backport lands on the shipped release line', () => {
  assert.deepEqual(['3.11.16', '3.0.22', '3.50.0', '1.1.1w', '1.18'].map(releaseLine), ['3.11', '3.0', '3.50', '1.1.1', '1.18']);
  assert.ok(laterOnLine('3.11.17', '3.11.16'));
  assert.ok(laterOnLine('1.1.1x', '1.1.1w'));
  assert.ok(!laterOnLine('3.11.16', '3.11.16'), 'the shipped version is not later');
  assert.ok(!laterOnLine('3.11.15', '3.11.16'));
  assert.ok(!laterOnLine('3.12.0', '3.11.16'), 'another line');
  assert.ok(!laterOnLine('3.110.1', '3.11.16'));
  assert.ok(!laterOnLine('3.11.17rc1', '3.11.16'), 'no pre-release');
  assert.ok(laterRelease('3.12.0', '3.11.16') && !laterRelease('3.12.0b1', '3.11.16') && !laterRelease('3.11.15', '3.11.16'));
});

test('fixCommits: only the fixing commits of the upstream repository, not of a fork', () => {
  const records = [
    { affected: [{ ranges: [gitRange(`${CPYTHON}.git`, 'BBB'), gitRange('https://github.com/fork/cpython', 'ccc'), { type: 'ECOSYSTEM', events: [{ fixed: '3.13.13' }] }] }] },
    { affected: [{ ranges: [gitRange(CPYTHON, 'aaa', 'bbb')] }] },
    null,
  ];
  assert.deepEqual(fixCommits(records, CPYTHON), ['aaa', 'bbb']);
});

test('upstreamVerdict: fix in the shipped tag, the first later release on the line, nothing, or not known', async () => {
  const target = { repo: CPYTHON, tag: 'v3.11.16', version: '3.11.16', tagOf: v => `v${v}` };
  const git = fakeGit({ main: ['v3.13.13', 'v3.14.0'], b16: ['v3.11.16', 'v3.11.17'], b18: ['v3.11.18'], b17: ['v3.11.17', 'v3.11.18', 'v3.11.17rc1'] });
  assert.deepEqual(await upstreamVerdict(['main', 'b16'], target, git), { backported: { commit: 'b16', tag: 'v3.11.16' } });
  assert.deepEqual(await upstreamVerdict(['b18', 'b17', 'main'], target, git), { fixedIn: { version: '3.11.17', tag: 'v3.11.17', commit: 'b17' } });
  assert.deepEqual(await upstreamVerdict(['main'], target, git), {}, 'fixed on newer lines only');
  assert.deepEqual(await upstreamVerdict(['main'], target, git, { anyLine: true }), { fixedIn: { version: '3.13.13', tag: 'v3.13.13', commit: 'main' } }, 'no fix version known: the first later release');
  assert.deepEqual(await upstreamVerdict(['main', 'b17'], target, git, { anyLine: true }), { fixedIn: { version: '3.11.17', tag: 'v3.11.17', commit: 'b17' } }, 'the line still comes first');
  assert.deepEqual(await upstreamVerdict(['main'], { ...target, repo: 'https://example.org/other' }, git), null);
  // OSV.dev lists the release commit "Python 3.11.17" next to the backport: the backport is named
  const withRelease = { ...fakeGit({ a17: ['v3.11.17'], b17: ['v3.11.17'] }), tagsPointingAt: async (repo, commit) => new Set(commit === 'a17' ? ['v3.11.17'] : []) };
  assert.deepEqual(await upstreamVerdict(['a17', 'b17'], target, withRelease), { fixedIn: { version: '3.11.17', tag: 'v3.11.17', commit: 'b17' } });
  assert.deepEqual(await upstreamVerdict(['a17'], target, withRelease), { fixedIn: { version: '3.11.17', tag: 'v3.11.17', commit: 'a17' } }, 'only the release commit: that one');
});

test('upstreamVerdict: a release commit is not a fix, and shows no backport in the releases after it', async () => {
  const target = { repo: CPYTHON, tag: 'v3.11.16', version: '3.11.16', tagOf: v => `v${v}` };
  // OSV.dev turns NVD's "before 3.1.5" into the commit "bump to 3.1.5 final"; every later release has that commit
  const tagged = { r315: 'v3.1.5', r1116: 'v3.11.16', r1117: 'v3.11.17' };
  const git = {
    ...fakeGit({ r315: ['v3.1.5', 'v3.11.16', 'v3.11.17'], r1116: ['v3.11.16', 'v3.11.17'], r1117: ['v3.11.17'], b16: ['v3.11.16', 'v3.11.17'], b17: ['v3.11.17'] }),
    tagsPointingAt: async (repo, commit) => new Set(tagged[commit] ? [tagged[commit]] : []),
  };
  assert.deepEqual(await upstreamVerdict(['r315'], target, git), {}, 'an old release in the shipped tag: not fixed by it');
  assert.deepEqual(await upstreamVerdict(['r315'], target, git, { anyLine: true }), {}, 'nor fixed in the next release');
  assert.deepEqual(await upstreamVerdict(['r1116'], target, git), {}, 'the shipped release itself: the finding stays');
  assert.deepEqual(await upstreamVerdict(['r315', 'b17'], target, git), { fixedIn: { version: '3.11.17', tag: 'v3.11.17', commit: 'b17' } });
  assert.deepEqual(await upstreamVerdict(['r315', 'r1117'], target, git), { fixedIn: { version: '3.11.17', tag: 'v3.11.17', commit: 'r1117' } }, 'a release commit still names its own release');
  assert.deepEqual(await upstreamVerdict(['r315', 'b16'], target, git), { backported: { commit: 'b16', tag: 'v3.11.16' } }, 'a fix in the shipped tag still counts');
});

test('native findings: a fix already in the shipped tag leaves the finding out with its commit and tag; git adds a fix version, never removes one', async () => {
  const pythonRange = { criteria: 'cpe:2.3:a:python:python:*:*:*:*:*:*:*:*', vulnerable: true, versionEndExcluding: '3.13.13' };
  const { fetchImpl } = stubFetch({
    vulnsByQuery: { [`GIT/${CPYTHON}@v3.11.16`]: ['PSF-2026-1', 'CVE-2026-4'] },
    advisories: {
      'PSF-2026-1': { id: 'PSF-2026-1', aliases: ['CVE-2026-2'], database_specific: { severity: 'HIGH' }, affected: [{ ranges: [gitRange(CPYTHON, 'main2', 'b17')] }] },
      // NVD-only: OSV.dev has the CVE record with its commits, but did not list it for the tag
      'CVE-2026-1': { id: 'CVE-2026-1', affected: [{ ranges: [gitRange(CPYTHON, 'main1', 'b16')] }] },
      'CVE-2026-4': { id: 'CVE-2026-4', database_specific: { severity: 'LOW' }, affected: [{ ranges: [gitRange(CPYTHON, 'main4')] }] },
      'CVE-2026-5': { id: 'CVE-2026-5', affected: [{ ranges: [gitRange(CPYTHON, 'main4')] }] },
    },
    nvd: { 'cpe:2.3:a:python:python:3.11.16': [nvdCve('CVE-2026-1', [pythonRange]), nvdCve('CVE-2026-2', [pythonRange]), nvdCve('CVE-2026-3', [pythonRange]), nvdCve('CVE-2026-5', [pythonRange])] },
  });
  const git = fakeGit({ b16: ['v3.11.16', 'v3.11.17'], b17: ['v3.11.17'], main1: ['v3.13.13'], main2: ['v3.13.13'], main4: ['v3.14.1', 'v3.15.0', 'v3.14.0rc1'] });
  const result = await quiet(() => checkVulnerabilities([{ entries: [entry('native', 'python3', '3.11.16')] }], { fetchImpl, nvdIntervalMs: 0, git }));
  assert.deepEqual(result.backported, [{
    ecosystem: 'native', name: 'python3', version: '3.11.16', id: 'CVE-2026-1', aliases: [], severity: 'critical', summary: 'CVE-2026-1 description', listedBy: ['nvd'],
    repo: CPYTHON, commit: 'b16', tag: 'v3.11.16',
  }]);
  const byId = Object.fromEntries(result.findings.map(f => [f.id, f]));
  // NVD's CVE-2026-2 is more severe than OSV.dev's PSF-2026-1 and is kept, the PSF record's commits still count
  assert.deepEqual(Object.keys(byId).sort(), ['CVE-2026-2', 'CVE-2026-3', 'CVE-2026-4', 'CVE-2026-5']);
  assert.deepEqual(byId['CVE-2026-2'].listedBy, ['osv', 'nvd']);
  assert.deepEqual(byId['CVE-2026-2'].fixed, ['3.13.13', '3.11.17'], 'NVD\'s version stays, git\'s is added');
  assert.deepEqual(byId['CVE-2026-2'].fixedFromGit, [{ version: '3.11.17', tag: 'v3.11.17', commit: 'b17', repo: CPYTHON }]);
  assert.deepEqual(byId['CVE-2026-3'].fixed, ['3.13.13'], 'no record with commits: as NVD gave it');
  assert.deepEqual(byId['CVE-2026-4'].fixed, ['3.14.1'], 'no fix version from the databases, none on the line: the first later release');
  assert.equal(byId['CVE-2026-5'].fixedFromGit, undefined, 'NVD names a fix on another line: git adds none there');
  assert.equal(byId['CVE-2026-3'].fixedFromGit, undefined);

  // without a clone (git answers null) every finding stays as NVD and OSV.dev gave it
  clearAdvisoryCache();
  const offline = await quiet(() => checkVulnerabilities([{ entries: [entry('native', 'python3', '3.11.16')] }], { fetchImpl, nvdIntervalMs: 0, git: { tagsContaining: async () => null } }));
  assert.deepEqual(offline.backported, []);
  assert.deepEqual(offline.findings.map(f => f.id).sort(), ['CVE-2026-1', 'CVE-2026-2', 'CVE-2026-3', 'CVE-2026-4', 'CVE-2026-5']);
  assert.ok(offline.findings.every(f => !f.fixedFromGit));
});

test('saveVulnerabilities stores the backported advisories and git\'s fix versions; an NVD outage keeps the stored backported ones', () => {
  const db = initDatabase(':memory:');
  const finding = { ecosystem: 'native', name: 'python3', version: '3.11.16', id: 'CVE-B', aliases: [], severity: 'high', summary: '', fixed: ['3.13.13', '3.11.17'],
    fixedFromGit: [{ version: '3.11.17', tag: 'v3.11.17', commit: 'b17', repo: CPYTHON }], listedBy: ['nvd'] };
  const backported = { ecosystem: 'native', name: 'python3', version: '3.11.16', id: 'CVE-A', aliases: ['PSF-1'], severity: 'moderate', summary: 's', listedBy: ['nvd'], repo: CPYTHON, commit: 'b16', tag: 'v3.11.16' };
  saveVulnerabilities(db, 'app', '1.0', { findings: [finding], backported: [backported] });
  assert.deepEqual(JSON.parse(getVulnerabilities(db, 'app', '1.0')[0].fixed_git), finding.fixedFromGit);
  assert.deepEqual(getBackportedAdvisories(db, 'app', '1.0'), [{
    ecosystem: 'native', name: 'python3', dep_version: '3.11.16', vuln_id: 'CVE-A', aliases: 'PSF-1', severity: 'moderate', summary: 's', listed_by: 'nvd', repo: CPYTHON, commit_sha: 'b16', tag: 'v3.11.16',
  }]);
  saveVulnerabilities(db, 'app', '1.0', { findings: [], nvdUnavailable: [{ ecosystem: 'native', name: 'python3', version: '3.11.16' }] });
  assert.deepEqual(getBackportedAdvisories(db, 'app', '1.0').map(r => r.vuln_id), ['CVE-A'], 'NVD down: kept');
  saveVulnerabilities(db, 'app', '1.0', { findings: [] });
  assert.deepEqual(getBackportedAdvisories(db, 'app', '1.0'), [], 'an answered lookup replaces them');
});
