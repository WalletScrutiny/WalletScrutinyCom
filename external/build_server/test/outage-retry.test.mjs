import './setup.mjs';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { findOutageSigns, outageRetryWaitMs } from '../outage-retry.mjs';

const labels = output => findOutageSigns(output).map(sign => sign.label);

describe('findOutageSigns', () => {
  test('the apt lines of the Bitkey and Mycelium runs of 2026-11-30', () => {
    const output = [
      'Err:5 https://snapshot.ubuntu.com/ubuntu/20260101T000000Z jammy InRelease',
      '  503  Service Unavailable [IP: 185.125.189.37 443]',
      'Err:6 https://snapshot.ubuntu.com/ubuntu/20260101T000000Z jammy-updates InRelease',
      '  500  Internal Server Error [IP: 185.125.189.69 443]',
      'E: Failed to fetch https://snapshot.ubuntu.com/ubuntu/dists/jammy/InRelease  503  Service Unavailable [IP: 185.125.189.37 443]',
    ].join('\r\n');
    assert.deepEqual(findOutageSigns(output), [
      { label: 'HTTP 5xx', count: 3, firstLine: '503  Service Unavailable [IP: 185.125.189.37 443]' }
    ]);
  });

  test('the Gradle line of the first Bitkit trial run', () => {
    assert.deepEqual(labels("   > Could not GET 'https://dl.google.com/dl/android/maven2/a.pom'.\n                     > Read timed out\n"), ['Read timed out']);
  });

  test('one line per tool', () => {
    for (const [line, label] of [
      ["> Could not GET 'https://repo.maven.apache.org/x.pom'. Received status code 502 from server: Bad Gateway", 'HTTP 5xx'],
      ['curl: (22) The requested URL returned error: 503', 'HTTP 5xx'],
      ['error: RPC failed; HTTP 504 curl 22 The requested URL returned error: 504', 'HTTP 5xx'],
      ['Error response from daemon: received unexpected HTTP status: 503 Service Unavailable', 'HTTP 5xx'],
      ['npm error 503 Service Temporarily Unavailable - GET https://registry.npmjs.org/left-pad', 'HTTP 5xx'],
      ["fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com", 'Could not resolve host'],
      ["W: Failed to fetch http://deb.debian.org/debian/dists/bookworm/InRelease  Temporary failure in name resolution", 'Could not resolve host'],
      ['npm error code EAI_AGAIN', 'Could not resolve host'],
      ['curl: (28) Connection timed out after 300001 milliseconds', 'Connection timed out'],
      ['npm error code ETIMEDOUT', 'Connection timed out'],
      ['Get "https://registry-1.docker.io/v2/": net/http: TLS handshake timeout', 'Connection timed out'],
      ['dial tcp: lookup proxy.golang.org: i/o timeout', 'Connection timed out'],
      ['curl: (7) Failed to connect to github.com port 443: Connection refused', 'Connection refused or reset'],
      ['curl: (56) OpenSSL SSL_read: Connection reset by peer, errno 104', 'Connection refused or reset'],
      ['npm error code ECONNRESET', 'Connection refused or reset'],
    ]) {
      assert.deepEqual(labels(line), [label], line);
    }
  });

  test('build output that only looks like it', () => {
    for (const line of [
      'Get:11 http://archive.ubuntu.com/ubuntu jammy-updates/main amd64 python3.10 amd64 3.10.12 [508 kB]',
      'Downloading https://services.gradle.org/distributions/gradle-8.5.0-bin.zip',
      '> Task :app:compileReleaseKotlin FAILED',
      'e: file:///src/App.kt:500:3 Unresolved reference: timeout',
      'error: status code 404 from https://example.com/missing.jar',
      'curl: (22) The requested URL returned error: 403',
      'HTTP 501 Not Implemented',
      'npm error 500 packages audited',
      'Build took 503 seconds; 500 Internal classes compiled',
      'BUILD FAILED in 5m 3s',
      'socket.setTimeout(500)',
    ]) {
      assert.deepEqual(labels(line), [], line);
    }
    assert.deepEqual(findOutageSigns(''), []);
    assert.deepEqual(findOutageSigns(undefined), []);
  });

  test('one entry per label, with a count and a first line fit for a log', () => {
    const signs = findOutageSigns([
      `\tRead timed out \u0007${'x'.repeat(300)}`,
      'Read timed out',
      'curl: (6) Could not resolve host: example.com',
    ].join('\n'));
    assert.deepEqual(signs.map(sign => [sign.label, sign.count]), [['Read timed out', 2], ['Could not resolve host', 1]]);
    assert.equal(signs[0].firstLine.length, 200);
    assert.match(signs[0].firstLine, /^Read timed out {2}x+$/);
  });
});

describe('outageRetryWaitMs', () => {
  const HOUR = 60 * 60 * 1000;
  const now = Date.parse('2026-12-02T12:00:00Z');

  test('no earlier outage: may run now', () => {
    assert.equal(outageRetryWaitMs(null, 6, now), 0);
  });

  test('waits until the retry hours have passed since the outage run ended', () => {
    assert.equal(outageRetryWaitMs(now - HOUR, 6, now), 5 * HOUR);
    assert.equal(outageRetryWaitMs(now - 6 * HOUR + 1, 6, now), 1);
    assert.equal(outageRetryWaitMs(now - 6 * HOUR, 6, now), 0);
    assert.equal(outageRetryWaitMs(now - 30 * HOUR, 6, now), 0);
  });
});
