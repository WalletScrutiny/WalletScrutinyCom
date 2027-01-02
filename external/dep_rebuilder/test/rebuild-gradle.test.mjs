// The Gradle build: what the host does with a Maven artifact and with the build step's output.
// The containers are faked (fake-gradle-cli.mjs); gradle-prepare.py and gradle-proxy.js run for real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';
import tls from 'tls';
import https from 'https';
import zlib from 'zlib';
import { createHash } from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { rebuildGradle, rebuildGradleWithRecipe, RECIPE_SANDBOX, gradleSourceOf, findArtifact, artifactFiles, compareArtifacts, withoutSignature, gradleReproducedNote, manifestSections, sameManifest, publishedHints,
  fitJdk, jdkAskedFor, gradleFailureLine, gradleTag, isGradleName, isGradleVersion, GRADLE_SCRIPT, PROXY_SCRIPT, ALLOWED_HOSTS, GRADLE_IMAGE, gradleImageExists,
  CACHED_HOSTS, GONE_HOSTS, centralBlockedUntil, noteCentralBlock, pruneMavenCache } from '../rebuild-gradle.mjs';
import { crc32 } from '../rebuild-pip.mjs';
import { parseRecipe } from '../recipes.mjs';
import { openDb, saveCandidates, saveRebuild, pending, labelOf, ECOSYSTEMS } from '../db.mjs';
import { feedRows } from '../site-export.mjs';
import { LIMITS, sandboxArgs } from '../sandbox.mjs';
import { CLONE_IMAGE } from '../../source_analysis/rebuildNpm.mjs';

const cli = fileURLToPath(new URL('./fake-gradle-cli.mjs', import.meta.url));
const sha1 = (b) => createHash('sha1').update(b).digest('hex');

// A plain zip: one deflated entry per file, in order, with a time per entry (what a jar packed again changes).
function zip(files, { time = 0, comment = '' } = {}) {
  const local = [], central = [];
  let at = 0;
  for (const [n, b] of Object.entries(files)) {
    const name = Buffer.from(n), body = Buffer.isBuffer(b) ? b : Buffer.from(b), packed = zlib.deflateRawSync(body), crc = crc32(body);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(8, 8); h.writeUInt16LE(time, 10);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(packed.length, 18); h.writeUInt32LE(body.length, 22); h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10); c.writeUInt16LE(time, 12);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(body.length, 24); c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE((0o100644 << 16) >>> 0, 38); c.writeUInt32LE(at, 42);
    local.push(h, name, packed); central.push(c, name);
    at += 30 + name.length + packed.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22), n = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(n, 8); end.writeUInt16LE(n, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(at, 16); end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...local, cd, end, Buffer.from(comment)]);
}
const CLASS = (body) => Buffer.concat([Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52]), Buffer.from(body)]); // Java 8
const MF = 'Manifest-Version: 1.0\r\nAutomatic-Module-Name: x.lib\r\n\r\n';
const JAR = { 'META-INF/MANIFEST.MF': MF, 'x/Lib.class': CLASS('lib'), 'x/Util.class': CLASS('util'), 'x/res.txt': 'hello\n' };
// The files as jarsigner leaves them: a hash of each in the manifest, and the two signature files. `sections`: what
// stands in the manifest instead for a file (null: nothing); `alg`: the hash.
const hashOf = (body, alg = 'SHA-256') => createHash(alg.replace('-', '').toLowerCase()).update(body).digest('base64');
function signed(files, { sections = {}, alg = 'SHA-256', key = 'BC2048KE', block = 'RSA' } = {}) {
  const { 'META-INF/MANIFEST.MF': mf, ...others } = files;
  const said = { ...Object.fromEntries(Object.entries(others).map(([f, b]) => [f, `${alg}-Digest: ${hashOf(b, alg)}\r\n`])), ...sections };
  const manifest = mf + Object.entries(said).filter(([, s]) => s !== null).map(([f, s]) => `Name: ${f}\r\n${s}\r\n`).join('');
  return { 'META-INF/MANIFEST.MF': manifest, [`META-INF/${key}.SF`]: 'Signature-Version: 1.0\r\n\r\n', [`META-INF/${key}.${block}`]: 'signature', ...others };
}

async function build(fake = {}, { files = JAR, ext = 'jar', name = 'org.x:lib', version = '1.0', builds = {}, source, sum = null, pom = null, recipe = null, cacheDir = null, pomStatus = 200, comment = '' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-'));
  cacheDir ??= path.join(root, 'maven-cache');
  const published = ext === 'aar' ? zip({ 'AndroidManifest.xml': '<manifest/>', 'classes.jar': zip(files), 'R.txt': '' }) : zip(files, { comment });
  const made = { published, ...Object.fromEntries(Object.entries(builds).map(([k, b]) => [k, b])) };
  for (const [k, b] of Object.entries(made)) fs.writeFileSync(path.join(root, k), b);
  Object.assign(process.env, { FAKE_GRADLE: JSON.stringify(fake), FAKE_EXT: ext, FAKE_CALLS: path.join(root, 'calls'), ...Object.fromEntries(Object.keys(made).map(k => [`FAKE_${k.toUpperCase()}`, path.join(root, k)])) });
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    if (!String(url).startsWith('https://repo1.maven.org/')) return { ok: false, status: 404 };
    if (url.endsWith('.pom') && pomStatus !== 200) return { ok: false, status: pomStatus };
    if (url.endsWith('.pom')) return { ok: true, status: 200, text: async () => pom ?? `<project><packaging>${ext}</packaging></project>` };
    if (url.endsWith('.sha1')) return { ok: true, status: 200, text: async () => `${sum ?? sha1(published)}  lib-1.0.${ext}\n` };
    return { ok: true, status: 200, arrayBuffer: async () => published };
  };
  const src = source === undefined ? { repoUrl: 'https://github.com/x/lib', tagOf: async () => ({ ref: 'v1.0', commit: 'a'.repeat(40), unlisted: null }) } : source;
  // (a recipe: what the service does with one, the tag being what its planning found)
  const res = recipe ? await rebuildGradleWithRecipe({ recipe, ref: 'r1.0', commit: 'b'.repeat(40), packages: [{ name, version }], workRoot: path.join(root, 'work'), fetchImpl, cli, cacheDir, limits: { ...LIMITS, phaseMs: 20000 } }) : null;
  const r = recipe ? res.rows[0] : await rebuildGradle({ name, version, source: src, workRoot: path.join(root, 'work'), fetchImpl, cli, cacheDir, limits: { ...LIMITS, phaseMs: 20000 } });
  const calls = fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  return { r, calls, asked, root, res, cacheDir };
}
const runs = (calls) => calls.filter(c => c.cmd === 'run');

test('a jar built again from the tag of its version is reproduced, and the build can only reach the proxy', async () => {
  const { r, calls, asked } = await build();
  assert.equal(r.result, 'reproduced', r.note);
  assert.equal(r.note, 'Byte-identical jar');
  assert.deepEqual([r.ecosystem, r.artifact, r.ref, r.commit, r.phase], ['gradle', 'lib-1.0.jar', 'v1.0', 'c'.repeat(40), null]);
  assert.equal(r.toolchain, 'Gradle 8.7, JDK 11 (JDK: ci.yml)');
  assert.deepEqual(asked.slice(0, 3), ['https://repo1.maven.org/maven2/org/x/lib/1.0/lib-1.0.pom', 'https://repo1.maven.org/maven2/org/x/lib/1.0/lib-1.0.jar.sha1', 'https://repo1.maven.org/maven2/org/x/lib/1.0/lib-1.0.jar']);
  const [clone, tools, b] = runs(calls);
  assert.deepEqual([clone.PHASE, clone.network, clone.image, tools.PHASE, tools.network, tools.image], ['clone', 'default', CLONE_IMAGE, 'tools', 'default', GRADLE_IMAGE]);
  assert.equal(tools.GRADLE, '8.7', 'the Gradle the wrapper names, downloaded by us');
  const internal = calls.find(c => c.cmd === 'network' && c.sub === 'create');
  assert.ok(internal.internal && internal.noDns, 'the build network is an internal one, without DNS');
  const ip = internal.subnet.replace(/0\/24$/, '2');
  assert.deepEqual([b.PHASE, b.network, b.out, b.JDK, b.TASK, b.PROXY, b.DUMMY_ENV, b.addHost, b.dns], ['build', internal.name, true, '11', 'publishToMavenLocal', 'proxy:3128', 'OSSRH_PASSWORD', `proxy:${ip}`, 'none']);
  assert.ok(!clone.addHost && !tools.addHost);
  const proxy = calls.find(c => c.cmd === 'proxy');
  assert.deepEqual([proxy.network, proxy.ip, proxy.allowed], [internal.name, ip, ALLOWED_HOSTS.join(',')]);
  assert.ok(calls.some(c => c.cmd === 'network' && c.sub === 'connect' && c.name.endsWith('-proxy') && c.to === 'podman'), 'the proxy, and only it, is also on the default network');
  assert.ok(calls.findLast(c => c.cmd === 'network').sub === 'rm', 'the network is removed after the build');
  assert.ok(!fs.existsSync(path.join(path.dirname(r.log), 'work')), 'the checkout is removed');
});

test('build metadata may differ: manifest attributes about the build, and Maven\'s record in META-INF/maven', async () => {
  const builds = {
    meta: zip({ ...JAR, 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nCreated-By: 17.0.2 (Eclipse Adoptium)\r\nAutomatic-Module-Name: x.lib\r\nBuild-Jdk-Spec: 17\r\n\r\n', 'META-INF/maven/org.x/lib/pom.properties': 'version=1.0-SNAPSHOT\n' }),
  };
  const { r } = await build({ build: { '11/publishToMavenLocal': { out: ['meta'] } } }, { builds });
  assert.equal(r.result, 'reproduced', r.note);
  assert.equal(r.note, 'All 4 files of the jar identical apart from build metadata (manifest attributes about the build, META-INF/maven)');
});

test('a manifest attribute that is not about the build, or a class, differs', async () => {
  const builds = {
    main: zip({ ...JAR, 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nAutomatic-Module-Name: x.other\r\n\r\n' }),
    cls: zip({ ...JAR, 'x/Util.class': CLASS('changed') }),
  };
  let { r } = await build({ build: { '11/publishToMavenLocal': { out: ['main'] } } }, { builds });
  assert.equal(r.note, 'Rebuilt tarball differs: 1 of 4 files differ (META-INF/MANIFEST.MF)');
  ({ r } = await build({ build: { '11/publishToMavenLocal': { out: ['cls'] } } }, { builds }));
  assert.deepEqual([r.result, r.phase, r.note], ['failed', 'compare', 'Rebuilt tarball differs: 1 of 4 files differ (x/Util.class)']);
  const db = openDb(':memory:');
  saveRebuild(db, { ...r, ecosystem: 'gradle', name: 'org.x:lib', version: '1.0' });
  assert.equal(feedRows(db)[0].verdict, 'unknown-command', 'our build command is a guess');
});

test('a signed and repacked jar (Bouncy Castle\'s): the signature is set aside when every hash in the manifest is right, a changed file still differs', async () => {
  const builds = {
    same: zip(JAR, { comment: 'PACK200' }),
    meta: zip({ ...JAR, 'META-INF/MANIFEST.MF': MF.replace(/\r\n$/, 'Created-By: 21.0.4 (Ubuntu)\r\n\r\n') }),
    cls: zip({ ...JAR, 'x/Util.class': CLASS('changed') }),
  };
  const files = signed(JAR), made = (out) => ({ build: { '11/publishToMavenLocal': { out: [out] } } });
  let { r } = await build(made('same'), { files, comment: 'PACK200', builds });
  assert.deepEqual([r.result, r.note], ['reproduced', 'All 6 files of the jar identical apart from the signature']);
  const db = openDb(':memory:');
  saveRebuild(db, { ...r, ecosystem: 'gradle', name: 'org.x:lib', version: '1.0' });
  assert.deepEqual(feedRows(db).map(f => [f.verdict, f.note]), [['reproduced', r.note]]);
  ({ r } = await build(made('meta'), { files, comment: 'PACK200', builds }));
  assert.equal(r.note, 'All 6 files of the jar identical apart from the signature and build metadata (manifest attributes about the build)');
  ({ r } = await build(made('cls'), { files, comment: 'PACK200', builds }));
  assert.deepEqual([r.result, r.phase, r.note], ['failed', 'compare', 'Rebuilt tarball differs: 1 of 6 files differ (x/Util.class)']);
  ({ r } = await build(made('same'), { files, comment: 'PACK201', builds }));
  assert.match(r.note, /could not be read: Not a plain zip archive/, 'any other comment is refused as before');
});

test('of all the build made, the closest jar is judged, by its files and not by its name', async () => {
  const builds = { other: zip({ 'y/Other.class': CLASS('o') }), cls: zip({ ...JAR, 'x/Util.class': CLASS('changed') }), repacked: zip(JAR, { time: 0x6000 }) };
  const { r } = await build({ build: { '11/publishToMavenLocal': { out: ['other', 'cls', 'repacked'] } } }, { builds });
  assert.equal(r.note, 'All 4 files of the jar identical');
  assert.match(fs.readFileSync(r.log, 'utf8'), /== closest so far: b\/lib\/build\/libs\/repacked\.jar/);
});

test('a jar of another module is no attempt at this one: the build made nothing to compare', async () => {
  // (what a build of JetBrains' Compose left for org.jetbrains.compose.ui:ui: components-splitpane, 2 of its 351 files by name)
  const builds = { other: zip({ 'META-INF/MANIFEST.MF': `${MF}Name: y/\r\nSealed: true\r\n`, 'y/Other.class': CLASS('o') }) };
  const { r } = await build({ build: { '11/publishToMavenLocal': { out: ['other'] }, '11/assemble': { out: ['other'] } } }, { builds });
  assert.deepEqual([r.result, r.phase, r.note], ['failed', 'build', 'build failed: it made no jar or aar with the files of this one']);
  const db = openDb(':memory:');
  saveRebuild(db, { ...r, ecosystem: 'gradle', name: 'org.x:lib', version: '1.0' });
  assert.equal(feedRows(db)[0].verdict, 'unknown-no-output', 'not "our rebuild differs"');
  const half = { half: zip({ 'META-INF/MANIFEST.MF': MF, 'x/Lib.class': CLASS('lib') }) };
  assert.match((await build({ build: { '11/publishToMavenLocal': { out: ['half'] } } }, { builds: half })).r.note, /^Rebuilt tarball differs: 2 missing/, 'half of its files: an attempt that differs');
});

test('an aar: the jars in it are compared by their files', async () => {
  const builds = { repacked: zip({ 'AndroidManifest.xml': '<manifest/>', 'classes.jar': zip(JAR, { time: 0x6000 }), 'R.txt': '' }) };
  const { r } = await build({ build: { '11/publishToMavenLocal': { out: ['repacked'] } } }, { ext: 'aar', builds });
  assert.equal(r.note, 'All 6 files of the aar identical');
  assert.equal(r.artifact, 'lib-1.0.aar');
});

test('a build that asks for another JDK gets it; one without publishToMavenLocal gets install, then assemble', async () => {
  let { r, calls } = await build({ build: { '11/publishToMavenLocal': { log: '* What went wrong:\nAndroid Gradle plugin requires Java 17 to run. You are currently using Java 11.', exit: 1, out: [] } } });
  assert.equal(r.result, 'reproduced');
  assert.deepEqual(runs(calls).filter(c => c.PHASE === 'build').map(c => c.JDK), ['11', '17']);
  assert.equal(r.toolchain, 'Gradle 8.7, JDK 17 (JDK: ci.yml)');
  ({ r, calls } = await build({ build: { '11/publishToMavenLocal': { log: "Task 'publishToMavenLocal' not found in root project 'x'.", exit: 1, out: [] }, '11/install': { exit: 1, out: [] }, '11/assemble': { exit: 1, out: [] } } }));
  assert.deepEqual(runs(calls).filter(c => c.PHASE === 'build').map(c => c.TASK), ['publishToMavenLocal', 'install', 'assemble']);
  assert.deepEqual([r.result, r.phase], ['failed', 'build']);
  ({ r, calls } = await build({ build: { '11/publishToMavenLocal': { log: '* What went wrong:\nExecution failed for task \':signIosPublication\'.', exit: 1, out: [] } } }));
  assert.deepEqual(runs(calls).filter(c => c.PHASE === 'build').map(c => c.TASK), ['publishToMavenLocal', 'assemble']);
  assert.equal(r.result, 'reproduced');
});

test('classes that come out different: the next JDK the clone step named, and the row says which one made it', async () => {
  const builds = { cls: zip({ ...JAR, 'x/Util.class': CLASS('changed') }) };
  const lines = ['== tool gradle', '== project directory: .', '== gradle 8.7', '== jdk 17 (ci.yml matrix)', '== jdk also 11', '== jdk also 21'];
  let { r, calls } = await build({ lines, build: { '17/publishToMavenLocal': { out: ['cls'] } } }, { builds });
  assert.deepEqual(runs(calls).filter(c => c.PHASE === 'build').map(c => c.JDK), ['17', '11']);
  assert.deepEqual([r.result, r.toolchain], ['reproduced', 'Gradle 8.7, JDK 11 (JDK: ci.yml matrix)']);
  ({ r, calls } = await build({ lines, build: { '17/publishToMavenLocal': { out: ['cls'] }, '11/publishToMavenLocal': { out: ['cls'] }, '21/publishToMavenLocal': { out: ['cls'] } } }, { builds }));
  assert.deepEqual(runs(calls).filter(c => c.PHASE === 'build').map(c => c.JDK), ['17', '11', '21'], 'each once');
  assert.deepEqual([r.result, r.phase], ['failed', 'compare']);
  ({ calls } = await build({ lines, build: { '17/publishToMavenLocal': { out: ['res'] } } }, { builds: { res: zip({ ...JAR, 'x/res.txt': 'other\n' }) } }));
  assert.equal(runs(calls).filter(c => c.PHASE === 'build').length, 1, 'no other JDK for a difference in a resource');
});

test('a build that fails says why, and what the proxy refused', async () => {
  const { r } = await build({ proxy: ['== proxy refused maven.example.com:443'], build: { '11/publishToMavenLocal': { log: "== proxy refused fake.example.com:443\n* What went wrong:\nCould not resolve all files for configuration ':lib:compileClasspath'.\n> Could not resolve com.example:z:1.0.", exit: 1, out: [] }, '11/assemble': { exit: 1, out: [] } } });
  assert.deepEqual([r.result, r.phase], ['failed', 'build']);
  assert.equal(r.note, "build failed: Could not resolve all files for configuration ':lib:compileClasspath'. > Could not resolve com.example:z:1.0.; the proxy refused maven.example.com:443");
});

test('a build that downloaded the very file it was to make proves nothing', async () => {
  const { r } = await build({ downloaded: true });
  assert.deepEqual([r.result, r.phase], ['failed', 'build']);
  assert.match(r.note, /downloaded org\.x:lib:1\.0 itself/);
});

test('what the build or the checkout prints cannot stand in for what the steps say', async () => {
  const lines = ['== tool gradle', '== project directory: .', `commit ${'e'.repeat(40)} x`, '== gradle 8.7', '== jdk 11 (ci.yml)'];
  let { r } = await build({ lines });
  assert.equal(r.commit, 'c'.repeat(40), 'the commit git log printed, not a line from the checkout');
  ({ r } = await build({ build: { '11/publishToMavenLocal': { log: '== build exit 0', exit: 1, out: [] }, '11/assemble': { exit: 1, out: [] } } }));
  assert.deepEqual([r.result, r.phase], ['failed', 'build'], 'the exit line is the script\'s last one');
});

test('what the build leaves that is no file is not read', async () => {
  const { r } = await build({ build: { '11/publishToMavenLocal': { out: ['link'] }, '11/assemble': { out: ['link'] } } });
  assert.deepEqual([r.result, r.note], ['failed', 'The build step left something other than a file']);
});

test('the clone and tools steps: failure, no build, no official Gradle', async () => {
  let { r, calls } = await build({ clone: 'fails' });
  assert.deepEqual([r.result, r.phase], ['failed', 'clone']);
  ({ r } = await build({ lines: ['== tool none'] }));
  assert.equal(r.note, 'The repository has neither a Gradle wrapper nor a pom.xml at its top');
  ({ r } = await build({ lines: ['== tool gradle', '== project directory: .', '== jdk 11 (x)'] }));
  assert.equal(r.note, 'The Gradle wrapper names no official Gradle distribution');
  ({ r } = await build({ lines: ['== tool gradle', '== project directory: ../up', '== gradle 8.7', '== jdk 11 (x)'] }));
  assert.equal(r.note, 'The clone step did not say where the build starts');
  ({ r, calls } = await build({ tools: 'fails' }));
  assert.deepEqual([r.result, r.phase], ['failed', 'tools']);
  assert.ok(!calls.some(c => c.cmd === 'proxy'), 'no proxy and no build');
  ({ r, calls } = await build({ lines: ['== tool maven', '== project directory: .', '== jdk 8 (the manifest)'], build: { '8/': { out: ['published'] } } }));
  assert.equal(r.result, 'reproduced');
  assert.ok(!runs(calls).some(c => c.PHASE === 'tools'), 'Maven comes with the image');
  assert.equal(r.toolchain, 'Maven, JDK 8 (JDK: the manifest)');
});

// A recipe for Gradle (recipes.mjs): the repository, tag and directory it names, its commands as the build.
const RECIPE = (over = {}) => parseRecipe({ schema: 1, id: 'fork', ecosystem: 'gradle', repo: 'https://github.com/x/fork', packages: ['org.x:*'], ref: 'r{version}', build: ['export JAVA_HOME=/opt/jdk21', 'gradle ":$ARTIFACT:publishToMavenLocal"'], ...over });
const ON21 = '== recipe java openjdk version "21.0.2" 2024-01-16'; // (what gradle-sandbox.sh says after the build)

test('a recipe\'s build: its repository, tag and directory, its commands in the build step, on the same closed network', async () => {
  const recipe = RECIPE({ dir: 'components' });
  const { r, res, calls, asked } = await build({ build: { '11/': { log: '== recipe gradle on openjdk version "17.0.9"\n== recipe java openjdk version "8.0.1"', after: ON21, out: ['published'] } } }, { recipe });
  assert.equal(r.result, 'reproduced', r.note);
  assert.deepEqual([r.recipe, r.repoUrl, r.ref, r.commit, r.sandbox, r.phase], [recipe.key, 'https://github.com/x/fork', 'r1.0', 'c'.repeat(40), RECIPE_SANDBOX, null]);
  assert.equal(r.toolchain, 'Gradle 8.7, JDK 21', 'the Java the recipe\'s last gradle call ran on as the script says it after the build: not the one the clone step chose, and nothing the build printed');
  assert.deepEqual([res.rows.length, res.log, res.out, res.seconds], [1, r.log, path.join(path.dirname(r.log), 'out'), r.seconds]);
  assert.ok(fs.readFileSync(r.log, 'utf8').includes(`== recipe ${recipe.key} https://github.com/x/fork r1.0\n`));
  assert.ok(!asked.some(u => /github|scm/.test(u)), 'the POM is read for the file to compare, not for where the source is');
  const [clone, tools, b, ...more] = runs(calls);
  assert.deepEqual([clone.PHASE, clone.REPO, clone.REF, clone.AT, clone.network], ['clone', 'https://github.com/x/fork', 'r1.0', 'components', 'default']);
  assert.equal(tools.PHASE, 'tools');
  const internal = calls.find(c => c.cmd === 'network' && c.sub === 'create');
  assert.deepEqual([b.PHASE, b.network, b.RECIPE_BUILD, b.VERSION, b.TASK, b.NAME, b.REF, b.PROXY, b.dns], ['build', internal.name, 'export JAVA_HOME=/opt/jdk21\ngradle ":$ARTIFACT:publishToMavenLocal"', '1.0', '', 'org.x:lib', 'r1.0', 'proxy:3128', 'none']);
  assert.ok(!('RECIPE_BUILD' in clone) && !('RECIPE_BUILD' in tools), 'the commands reach no step with an open network');
  assert.equal(more.length, 0);
  // without a recipe nothing of this is said
  const plain = await build();
  const pb = runs(plain.calls)[2];
  assert.ok(!('RECIPE_BUILD' in pb) && !('VERSION' in pb) && plain.r.recipe === undefined && runs(plain.calls)[0].AT === '');
});

test('a recipe\'s build runs once: no other JDK when the classes differ, no other task when it fails', async () => {
  const lines = ['== tool gradle', '== project directory: .', '== gradle 8.7', '== jdk 17 (ci.yml)', '== jdk also 11'];
  let t = await build({ lines, build: { '17/': { out: ['other'] } } }, { recipe: RECIPE(), builds: { other: zip({ ...JAR, 'x/Lib.class': CLASS('else') }) } });
  assert.equal(t.r.result, 'failed', t.r.note);
  assert.equal(t.r.phase, 'compare');
  assert.match(t.r.note, /x\/Lib\.class/);
  assert.equal(t.r.toolchain, 'Gradle 8.7, JDK 17', 'the JDK of the clone step when the commands chose none');
  assert.equal(runs(t.calls).filter(c => c.PHASE === 'build').length, 1);
  assert.equal(t.r.recipe, RECIPE().key);
  const WRONG = 'FAILURE: Build failed with an exception.\n\n* What went wrong:\nTask \':lib:publishToMavenLocal\' not found in project \':lib\'.';
  t = await build({ lines, build: { '17/': { log: WRONG, after: ON21, exit: 1, out: [] } } }, { recipe: RECIPE() });
  assert.deepEqual([t.r.result, t.r.phase, t.r.recipe], ['failed', 'build', RECIPE().key]);
  assert.match(t.r.note, /^build failed: Task ':lib:publishToMavenLocal' not found in project/);
  assert.equal(t.r.toolchain, 'Gradle 8.7, JDK 21');
  assert.equal(runs(t.calls).filter(c => c.PHASE === 'build').length, 1, 'not install, not assemble');
  // A build that failed is a failed build whatever it left behind: the file of a step before the failure is not judged,
  // not as reproduced and not as differing (which a recipe's result would publish as not reproducible).
  for (const out of ['published', 'other']) {
    t = await build({ lines, build: { '17/': { log: WRONG, exit: 1, out: [out] } } }, { recipe: RECIPE(), builds: { other: zip({ ...JAR, 'x/Lib.class': CLASS('else') }) } });
    assert.deepEqual([t.r.result, t.r.phase], ['failed', 'build'], out);
    assert.match(t.r.note, /^build failed: Task/);
  }
  // (the generic build goes on after a task that failed, --continue, and judges what it has)
  t = await build({ lines, build: { '17/publishToMavenLocal': { log: WRONG, exit: 1, out: ['published'] } } });
  assert.equal(t.r.result, 'reproduced');
});

test('a recipe whose directory has no Gradle build fails at the clone; a version there is nothing to compare for is filed under the recipe too', async () => {
  let t = await build({ lines: ['== tool none'] }, { recipe: RECIPE({ dir: 'components' }) });
  assert.deepEqual([t.r.result, t.r.phase, t.r.note], ['failed', 'clone', 'The repository has no Gradle build in components']);
  assert.equal(runs(t.calls).length, 1);
  t = await build({ lines: ['== tool maven', '== project directory: .'] }, { recipe: RECIPE() });
  assert.deepEqual([t.r.result, t.r.phase, t.r.note], ['failed', 'clone', 'The repository has no Gradle build at its top']);
  t = await build({}, { recipe: RECIPE(), pom: '<project><packaging>pom</packaging></project>' });
  assert.deepEqual([t.r.result, t.r.recipe, t.calls.length, t.res.log, t.res.out], ['unsupported', RECIPE().key, 0, null, null]);
  await assert.rejects(rebuildGradleWithRecipe({ recipe: RECIPE(), ref: 'r1.0', packages: [{ name: 'org.x:a', version: '1.0' }, { name: 'org.x:b', version: '1.0' }], workRoot: os.tmpdir(), cli }), /one artifact at a time/);
});

test('without the image of the build nothing is built and no result is kept', async () => {
  let calls;
  await assert.rejects(build({ noImage: true }).then((b) => { calls = b.calls; }), /the image localhost\/dep-rebuilder-jdk:1 is not built on this host/);
  assert.equal(calls, undefined);
  assert.ok(!fs.existsSync(process.env.FAKE_CALLS), 'no container was started');
  assert.ok(gradleImageExists(cli) === false && (process.env.FAKE_GRADLE = '{}') && gradleImageExists(cli) === true);
});

test('versions there is nothing to compare for are unsupported, and nothing is built', async () => {
  let { r, calls } = await build({}, { pom: '<project><packaging>pom</packaging></project>' });
  assert.deepEqual([r.result, r.note], ['unsupported', 'The version is packaged as pom, not as a jar or aar']);
  assert.equal(calls.length, 0);
  ({ r } = await build({}, { name: 'org.x:lib; rm -rf' }));
  assert.equal(r.result, 'unsupported');
  await assert.rejects(build({}, { sum: 'f'.repeat(40) }), /does not have the repository's checksum/);
  ({ r } = await build({}, { source: null }));
  assert.equal(r.note, 'No source repository found for this package');
  ({ r } = await build({}, { source: { repoUrl: 'https://github.com/x/lib', tagOf: async () => ({ ref: null, unlisted: null }) } }));
  assert.equal(r.note, 'The repository has no tag for this version');
});

test('findArtifact: Maven Central, then Google, then JitPack; the packaging names the file', async () => {
  const hosts = { 'https://dl.google.com/dl/android/maven2/a/b/1.0/b-1.0.pom': '<project><packaging>aar</packaging></project>' };
  const fetchImpl = async (url) => (hosts[url] ? { ok: true, status: 200, text: async () => hosts[url] } : { ok: false, status: 404 });
  assert.deepEqual(await findArtifact('a:b', '1.0', fetchImpl), { base: 'https://dl.google.com/dl/android/maven2', ext: 'aar', url: 'https://dl.google.com/dl/android/maven2/a/b/1.0/b-1.0.aar', sha1: null });
  assert.equal((await findArtifact('a:b', '1.0@jar', fetchImpl)).ext, 'jar', 'a version that names its file');
  assert.match((await findArtifact('a:c', '1.0', fetchImpl)).none, /^Not in Maven Central/);
  hosts['https://jitpack.io/com/github/u/r/1.0/r-1.0.pom'] = '<project/>';
  hosts['https://jitpack.io/com/github/u/r/1.0/r-1.0.jar.sha1'] = 'f'.repeat(40);
  assert.equal((await findArtifact('com.github.u:r', '1.0', fetchImpl)).sha1, null, 'JitPack\'s checksum can be of an earlier build');
  hosts['https://repo1.maven.org/maven2/a/d/1.0/d-1.0.pom'] = '<project><parent><packaging>pom</packaging></parent><packaging>bundle</packaging></project>';
  assert.equal((await findArtifact('a:d', '1.0', fetchImpl)).ext, 'jar', 'an OSGi bundle is a jar; the parent\'s packaging is not this one\'s');
});

test('a signature is set aside only when each file has a hash in the manifest and every hash is right', () => {
  const note = (want, got = JAR) => gradleReproducedNote(compareArtifacts(artifactFiles(zip(want)), artifactFiles(zip(got)), zip(want), zip(got)), 'jar');
  const ok = 'All 6 files of the jar identical apart from the signature';
  for (const alg of ['SHA1', 'SHA-1', 'SHA-256', 'SHA-384', 'SHA-512']) assert.equal(note(signed(JAR, { alg })), ok, alg);
  for (const block of ['DSA', 'EC']) assert.equal(note(signed(JAR, { block })), ok, block);
  const two = { ...signed(JAR), 'META-INF/BC1024KE.SF': 'x', 'META-INF/BC1024KE.DSA': 'x' };
  assert.match(note(two), /^All 8 files .* apart from the signature$/, 'two signers');
  const right = `SHA-256-Digest: ${hashOf(JAR['x/Lib.class'])}\r\n`;
  // what stands next to a hash, and a section without one, stay and are compared
  const sealed = { ...JAR, 'META-INF/MANIFEST.MF': `${MF}Name: x/Lib.class\r\nSealed: true\r\n\r\n` };
  assert.equal(note(signed(JAR, { sections: { 'x/Lib.class': `${right}Sealed: true\r\n` } }), sealed), ok);
  assert.equal(note(signed(JAR, { sections: { 'x/Lib.class': `${right}Sealed: true\r\n` } })), null);
  assert.equal(note(signed(JAR, { sections: { 'x/': 'Sealed: true\r\n' } })), null);

  const wrong = `SHA-256-Digest: ${hashOf('other')}\r\n`;
  const refused = {
    'a wrong hash': signed(JAR, { sections: { 'x/Lib.class': wrong } }),
    'a right hash and a wrong one': signed(JAR, { sections: { 'x/Lib.class': `${right}SHA-512-Digest: ${hashOf('other', 'SHA-512')}\r\n` } }),
    'a file without a hash': signed(JAR, { sections: { 'x/Lib.class': null } }),
    'a hash of a file that is not there': signed(JAR, { sections: { 'x/Gone.class': right } }),
    'a kind of hash we do not know': signed(JAR, { sections: { 'x/Lib.class': `${right}MD5-Digest: eA==\r\n` } }),
    'two hashes of one file': (() => { const f = signed(JAR); return { ...f, 'META-INF/MANIFEST.MF': `${f['META-INF/MANIFEST.MF']}Name: x/Lib.class\r\n${right}\r\n` }; })(),
    'a hash list without the signature over it': (({ 'META-INF/BC2048KE.RSA': _, ...f }) => f)(signed(JAR)),
    'a signature of another name': (({ 'META-INF/BC2048KE.RSA': b, ...f }) => ({ ...f, 'META-INF/OTHER.RSA': b }))(signed(JAR)),
    'files named as a signature in another folder': { ...signed(JAR), 'x/META-INF/BC2048KE.SF': 'x', 'x/META-INF/BC2048KE.RSA': 'x' },
    'a signature under a longer name than jarsigner gives one': { ...signed(JAR), 'META-INF/LONGERNAME.SF': 'x', 'META-INF/LONGERNAME.RSA': 'x' },
    'hashes without signature files': (({ 'META-INF/BC2048KE.RSA': _, 'META-INF/BC2048KE.SF': __, ...f }) => f)(signed(JAR)),
    'no manifest': (({ 'META-INF/MANIFEST.MF': _, ...f }) => f)(signed(JAR)),
  };
  for (const [what, want] of Object.entries(refused)) {
    assert.equal(withoutSignature(artifactFiles(zip(want))), null, what);
    assert.equal(note(want), null, what);
  }
  // the files are compared whatever the hashes say: one changed after the signing, and one signed as it is that our build makes otherwise
  assert.equal(note({ ...signed(JAR), 'x/Lib.class': CLASS('swapped') }), null);
  assert.equal(note({ ...signed(JAR), 'x/Lib.class': CLASS('swapped') }, { ...JAR, 'x/Lib.class': CLASS('swapped') }), null, 'a wrong hash counts as different even when our build makes that very file');
  assert.equal(note(signed({ ...JAR, 'x/Lib.class': CLASS('swapped') })), null);
  assert.equal(note(signed({ ...JAR, 'x/Extra.class': CLASS('extra') })), null, 'a signed file that our build does not make');
  assert.equal(note(signed(JAR), { ...JAR, 'META-INF/MANIFEST.MF': MF.replace('x.lib', 'x.other') }), null, 'the rest of the manifest is compared');
  // only what the publisher added is set aside
  assert.equal(note(JAR, signed(JAR)), null, 'ours signed, the published one not');
  const both = signed(JAR);
  assert.equal(gradleReproducedNote(compareArtifacts(artifactFiles(zip(both)), artifactFiles(zip(both)), zip(both), zip(both)), 'jar'), 'Byte-identical jar');
});

test('compareArtifacts, manifests as data, and the hints of the published file', () => {
  const a = artifactFiles(zip(JAR));
  assert.deepEqual([...a.keys()], Object.keys(JAR));
  const lint = artifactFiles(zip({ 'classes.jar': zip(JAR), 'lint.jar': zip({ 'x/Check.class': CLASS('c') }) }));
  assert.ok(lint.has('lint.jar!/x/Check.class'), 'the lint checks in an aar are compared by their files too');
  // every jar in an aar unpacks into this process: one limit for all of them
  const many = zip({ 'classes.jar': zip({ 'a.bin': Buffer.alloc(600) }), 'libs/a.jar': zip({ 'a.bin': Buffer.alloc(600) }), 'libs/b.jar': zip({ 'a.bin': Buffer.alloc(600) }) });
  assert.equal(artifactFiles(many, { maxBytes: 1800 }).size, 3);
  assert.throws(() => artifactFiles(many, { maxBytes: 1799 }), /more than 0 MB unpacked, the jars inside it included/);
  // Maven's archiver writes mode 0o177777 on some directory entries
  const dirs = zip({ 'META-INF/maven/': '', ...JAR });
  dirs.writeUInt32LE(((0o177777 << 16) | 0x10) >>> 0, dirs.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 38);
  assert.deepEqual([...artifactFiles(dirs).keys()], Object.keys(JAR), 'a directory entry of any mode in a jar');
  assert.ok(sameManifest(Buffer.from('Manifest-Version: 1.0\nCreated-By: Maven\nMain-Class: x.M\n\nName: x/\nSealed: true\n'), Buffer.from('Manifest-Version: 1.0\r\nMain-Class: x.M\r\nBuilt-By: me\r\n\r\nName: x/\r\nSealed: true\r\n')));
  assert.ok(!sameManifest(Buffer.from('Manifest-Version: 1.0\nMain-Class: x.M\n'), Buffer.from('Manifest-Version: 1.0\nMain-Class: x.N\n')));
  assert.ok(!sameManifest(Buffer.from('Manifest-Version: 1.0\n\nName: x/\nSealed: true\n'), Buffer.from('Manifest-Version: 1.0\n')), 'a section of its own counts');
  assert.ok(!sameManifest(Buffer.from('Manifest-Version: 1.0\nA: 1\nA: 2\n'), Buffer.from('Manifest-Version: 1.0\nA: 2\n')), 'an attribute twice is no manifest we read');
  assert.equal(manifestSections(Buffer.from('Manifest-Version: 1.0\nLong: a\n b\n'))[0].get('long'), 'ab');
  // what Java's reader refuses is not "the same apart from the build": found by comparing 60,000 pairs with java.util.jar.Manifest
  assert.ok(!sameManifest(Buffer.from('Manifest-Version: 1.0\n\nName: x/\nSealed: true\n'), Buffer.from('Manifest-Version: 1.0\n\nName: x/\nSealed: true\n\nCreated-By: Maven\n')), 'a section that names no entry');
  assert.ok(!sameManifest(Buffer.from('Manifest-Version: 1.0\nBuilt-By: me\n'), Buffer.from('Manifest-Version: 1.0\nBuilt-By:me\n')), 'no space after the colon');
  assert.ok(sameManifest(Buffer.from('Manifest-Version: 1.0\n\nName: x/\nBuild-Date: a\n'), Buffer.from('Manifest-Version: 1.0\n\nName: x/\nBuild-Date: b\n')), 'a build attribute of an entry');
  const crlf = compareArtifacts(a, artifactFiles(zip({ ...JAR, 'x/res.txt': 'hello\r\n' })), zip(JAR), Buffer.alloc(0));
  assert.deepEqual([crlf.lineEndings, gradleReproducedNote(crlf, 'jar')], [['x/res.txt'], 'All 4 files of the jar identical apart from line endings in 1 file']);
  const crlfBinary = compareArtifacts(artifactFiles(zip({ 'lib/x.so': Buffer.from('\0a\r\n') })), artifactFiles(zip({ 'lib/x.so': Buffer.from('\0a\n') })), Buffer.alloc(1), Buffer.alloc(0));
  assert.deepEqual(crlfBinary.changed, ['lib/x.so'], 'never for a file with a NUL byte');
  const record = compareArtifacts(a, artifactFiles(zip({ ...JAR, 'META-INF/maven/org.x/lib/pom.xml': '<project/>', 'META-INF/maven/org.x/lib/x.class': CLASS('x') })), Buffer.alloc(1), Buffer.alloc(0));
  assert.deepEqual([record.metadata, record.extra], [['META-INF/maven/org.x/lib/pom.xml'], ['META-INF/maven/org.x/lib/x.class']], 'only the POM and its properties are Maven\'s record');
  const crlfClass = compareArtifacts(artifactFiles(zip({ 'a.class': 'x\r\n' })), artifactFiles(zip({ 'a.class': 'x\n' })), Buffer.alloc(1), Buffer.alloc(0));
  assert.deepEqual(crlfClass.changed, ['a.class'], 'never for a class file');
  const noUtil = Object.fromEntries(Object.entries({ ...JAR, extra: 'e' }).filter(([k]) => k !== 'x/Util.class'));
  const missing = compareArtifacts(a, artifactFiles(zip(noUtil)), Buffer.alloc(1), Buffer.alloc(0));
  assert.deepEqual([missing.missing, missing.extra, gradleReproducedNote(missing, 'jar')], [['x/Util.class'], ['extra'], null]);
  assert.deepEqual(publishedHints(artifactFiles(zip({ 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nCreated-By: Apache Maven 3.6.3\nBuild-Jdk: 1.8.0_231\n' }))), { jdk: 8, why: 'the manifest', madeBy: 'maven' });
  assert.deepEqual(publishedHints(artifactFiles(zip({ 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nCreated-By: 11.0.2 (Oracle Corporation)\n' }))), { jdk: 11, why: 'the manifest', madeBy: '' });
  assert.equal(publishedHints(artifactFiles(zip({ 'a.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 61]), 'META-INF/versions/21/a.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 65]) }))).classes, 17, 'class files of Java 17; a newer one for a newer Java on purpose does not count');
});

test('the JDK a failed build asks for, the line that says why, tags, names', () => {
  assert.deepEqual([8, 9, 11, 16, 17, 22, 40].map(fitJdk), [8, 11, 11, 17, 17, 25, 25]);
  assert.equal(jdkAskedFor('Android Gradle plugin requires Java 17 to run.', 11), 17);
  assert.equal(jdkAskedFor('Dependency requires at least JVM runtime version 11. This build uses a Java 8 JVM.', 8), 11);
  assert.equal(jdkAskedFor('Unsupported class file major version 61', 17), 11, 'a JDK too new for that Gradle: the next older one');
  assert.equal(jdkAskedFor('Could not determine java version from \'11.0.2\'.', 11), 8);
  assert.equal(jdkAskedFor('requires Java 8', 11), null, 'never older than asked when it asks for a minimum');
  assert.equal(jdkAskedFor('BUILD FAILED', 11), null);
  assert.equal(gradleFailureLine('> Task :x\n* What went wrong:\nExecution failed for task \':compileKotlin\'.\n> Compilation error\n\n* Try:'), "Execution failed for task ':compileKotlin'. > Compilation error");
  assert.equal(gradleFailureLine('[ERROR] Failed to execute goal on project x: Could not resolve dependencies\n[ERROR] -> [Help 1]\n[ERROR] \n'), '[ERROR] Failed to execute goal on project x: Could not resolve dependencies');
  const tags = new Map([['v1.2.0', 'a'], ['lib-1.3.0', 'b'], ['koin-4.2.2', 'c'], ['1.4', 'd']]);
  assert.equal(gradleTag(tags, 'org.x:lib', '1.2.0'), 'v1.2.0');
  assert.equal(gradleTag(tags, 'org.x:lib', '1.3.0'), 'lib-1.3.0');
  assert.equal(gradleTag(tags, 'io.insert-koin:koin-compose-android', '4.2.2', 'https://github.com/InsertKoinIO/koin'), 'koin-4.2.2', 'the repository\'s name in front');
  assert.equal(gradleTag(tags, 'org.x:lib', '1.4.0'), null);
  assert.ok(isGradleName('io.github.x:y-z_1') && !isGradleName('x') && !isGradleName('a:b:c') && !isGradleName('a:b c'));
  assert.ok(isGradleVersion('1.0') && isGradleVersion('1.0@aar') && isGradleVersion('a1b2c3d') && !isGradleVersion('1.0/../x') && !isGradleVersion('[1.0,2.0)'));
});

test('gradleSourceOf: the repository the POM names, a JitPack name\'s own, a JitPack commit', async () => {
  const db = openDb(':memory:');
  let resolved = 0;
  const resolve = async () => { resolved++; return { url: null }; };
  const lsRemote = async () => new Map([['v0.86.0', 'e'.repeat(40)]]);
  const s = await gradleSourceOf(db, 'com.github.komputing:kethereum', '0.86.0', { resolve, lsRemote });
  assert.equal(s.repoUrl, 'https://github.com/komputing/kethereum');
  assert.deepEqual(await s.tagOf(), { ref: 'v0.86.0', commit: 'e'.repeat(40), unlisted: null });
  await gradleSourceOf(db, 'com.github.komputing:kethereum', '0.86.0', { resolve, lsRemote });
  assert.equal(resolved, 1, 'kept');
  const c = await gradleSourceOf(db, 'com.github.komputing:kethereum', 'abc1234def', { resolve, lsRemote: async () => new Map() });
  assert.deepEqual(await c.tagOf(), { ref: 'abc1234def', commit: null, unlisted: null }, 'a JitPack version that is a commit');
  const kit = await gradleSourceOf(db, 'com.github.horizontalsystems.bitcoin-kit-android:ecashkit', '1f581d1', { resolve, lsRemote: async () => new Map() });
  assert.equal(kit.repoUrl, 'https://github.com/horizontalsystems/bitcoin-kit-android', 'one module of a repository that builds several');
  assert.deepEqual(await kit.tagOf(), { ref: '1f581d1', commit: null, unlisted: null });
  assert.equal((await gradleSourceOf(db, 'com.github.x.y.z:m', '1.0', { resolve, lsRemote })).repoUrl, 'https://github.com/x/y.z', 'a repository name may have a dot, a user name not');
  assert.equal(await gradleSourceOf(db, 'org.x:none', '1.0', { resolve, lsRemote }), null);
  const d = await gradleSourceOf(db, 'com.github.komputing:kethereum', '20210101', { resolve, lsRemote: async () => new Map() });
  assert.equal((await d.tagOf()).ref, null, 'digits alone are a date, not a commit');
  await assert.rejects(gradleSourceOf(db, 'org.x:down', '1.0', { resolve: async () => { throw new Error('HTTP 503'); }, lsRemote }), /503/);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM sources WHERE name = 'org.x:down'`).get().n, 0, 'a lookup that failed is not stored as no repository');
});

test('Maven artifacts are candidates, queued and published like the others', () => {
  assert.ok(ECOSYSTEMS.includes('gradle'));
  assert.equal(labelOf({ ecosystem: 'gradle', name: 'org.x:lib', version: '1.0' }), 'gradle:org.x:lib@1.0');
  const db = openDb(':memory:');
  saveCandidates(db, [{ ecosystem: 'gradle', name: 'org.x:lib', version: '1.0', wallets: 2, wallets_any: 2 }]);
  assert.deepEqual(pending(db, { ecosystem: ECOSYSTEMS }).map(labelOf), ['gradle:org.x:lib@1.0']);
  saveRebuild(db, { ecosystem: 'gradle', name: 'org.x:lib', version: '1.0', result: 'reproduced', note: 'All 4 files of the jar identical apart from build metadata (META-INF/maven)', seconds: 5 });
  assert.equal(feedRows(db)[0].verdict, 'reproduced');
  assert.deepEqual(pending(db, { ecosystem: ECOSYSTEMS }), []);
});

test('JetBrains Compose and AndroidX wait for a recipe: left out of the queue, nothing saved', () => {
  const db = openDb(':memory:');
  const names = ['org.jetbrains.compose:compose-gradle-plugin', 'org.jetbrains.compose.ui:ui', 'org.jetbrains.compose.material3.adaptive:adaptive',
    'org.jetbrains.composer:x', 'org.jetbrains.kotlinx:kotlinx-coroutines-core', 'org.jetbrains.compose.ui-x:y',
    'org.jetbrains.androidx.lifecycle:lifecycle-runtime', 'androidx.lifecycle:lifecycle-runtime'];
  saveCandidates(db, names.map(name => ({ ecosystem: 'gradle', name, version: '1.0', wallets: 1, wallets_any: 1 })));
  saveCandidates(db, [{ ecosystem: 'npm', name: 'org.jetbrains.compose.ui:ui', version: '1.0', wallets: 1, wallets_any: 1 }]);
  assert.deepEqual(pending(db, { ecosystem: ECOSYSTEMS }).map(labelOf).sort(),
    ['gradle:androidx.lifecycle:lifecycle-runtime@1.0', 'gradle:org.jetbrains.composer:x@1.0', 'gradle:org.jetbrains.kotlinx:kotlinx-coroutines-core@1.0', 'org.jetbrains.compose.ui:ui@1.0'].sort(),
    'the group and its subgroups only; another ecosystem keeps a name like it');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM rebuilds').get().n, 0);
});

test('the sandbox script carries its helper and parses; the build step is the only one on the build network', () => {
  assert.ok(!GRADLE_SCRIPT.includes('__GRADLE_'));
  assert.equal(spawnSync('bash', ['-n'], { input: GRADLE_SCRIPT }).status, 0);
  const steps = GRADLE_SCRIPT.split(/^(?=clone\)|tools\)|build\))/m);
  assert.equal(steps.length, 4);
  assert.ok(steps[2].includes('services.gradle.org/distributions') && steps[2].includes('sha256sum -c'), 'the tools step checks what it downloads');
  assert.ok(!/gradlew/.test(steps[3]), 'the repository\'s wrapper is never started');
  assert.ok(steps[1].includes(`"\${MADE_BY:-}" "\${AT:-}"`), 'the clone step tells its helper the directory a recipe names');
  assert.ok(!steps[1].includes('RECIPE_BUILD') && !steps[2].includes('RECIPE_BUILD') && steps[3].includes('bash -eu -o pipefail -c "$RECIPE_BUILD" </dev/null'), 'a recipe\'s commands run in the build step only');
  const args = sandboxArgs({ image: 'i', name: 'n', workDir: '/tmp/w', env: {}, network: 'dr-net', cli: 'podman', uid: 1, gid: 1 });
  assert.equal(args[args.indexOf('--network') + 1], 'dr-net');
  assert.ok(!sandboxArgs({ image: 'i', name: 'n', workDir: '/tmp/w', env: {}, cli: 'podman', uid: 1, gid: 1 }).includes('--network'));
});

// gradle-prepare.py, run for real on small checkouts
const python = spawnSync('python3', ['-I', '-c', 'pass']).status === 0;
const PREPARE = fs.readFileSync(new URL('../gradle-prepare.py', import.meta.url), 'utf8');
function prepare(files, hint = ['0', '', '']) {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-prepare-'));
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true }); fs.writeFileSync(path.join(src, f), text); }
  const r = spawnSync('python3', ['-I', '-c', PREPARE, src, ...hint], { encoding: 'utf8' });
  return { status: r.status, lines: r.stdout.trim().split('\n'), err: r.stderr, src };
}
const WRAPPER = (v, sum = '') => `distributionUrl=https\\://services.gradle.org/distributions/gradle-${v}-bin.zip\n${sum ? `distributionSha256Sum=${sum}\n` : ''}`;

test('gradle-prepare.py: the wrapper, its Gradle, the JDK, credentials the scripts read', { skip: !python }, () => {
  let r = prepare({ gradlew: '', 'gradle/wrapper/gradle-wrapper.properties': WRAPPER('8.7', 'a'.repeat(64)), '.github/workflows/publish.yml': 'java-version: "17"', '.github/workflows/ci.yml': 'java-version: 11',
    'lib/build.gradle.kts': 'val u = System.getenv("OSSRH_USERNAME")\nval k = System.getenv(\'SIGNING_KEY\')', 'samples/gradlew': '' });
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.lines, ['== tool gradle', '== project directory: .', '== gradle 8.7', `== gradle sha256 ${'a'.repeat(64)}`, '== jdk 17 (publish.yml)', '== jdk also 11', '== env OSSRH_USERNAME', '== env SIGNING_KEY']);
  r = prepare({ 'android/gradlew': '', 'android/gradle/wrapper/gradle-wrapper.properties': WRAPPER('4.10.3'), '.travis.yml': 'jdk: oraclejdk8' });
  assert.deepEqual(r.lines, ['== tool gradle', '== project directory: android', '== gradle 4.10.3', '== jdk 8 (.travis.yml)'], 'no JDK the Gradle cannot run on');
  r = prepare({ gradlew: '', 'gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=https\\://mirror.example.com/gradle-8.7-bin.zip' });
  assert.deepEqual(r.lines, ['== tool gradle', '== project directory: .', '== jdk 11 (nothing names one)', '== jdk also 17'], 'no Gradle from anywhere else');
  r = prepare({ gradlew: '', 'gradle/wrapper/gradle-wrapper.properties': WRAPPER('6.1') });
  assert.equal(r.lines[3], '== jdk 11 (Gradle 6.1)');
  r = prepare({ 'pom.xml': '<project/>', 'build.gradle': '' }, ['8', 'the manifest', 'maven']);
  assert.deepEqual(r.lines, ['== tool maven', '== project directory: .', '== jdk 8 (the manifest)'], 'Maven when the published file says Maven made it');
  r = prepare({ 'build.gradle': '' });
  assert.deepEqual(r.lines, ['== tool gradle', '== project directory: .', '== gradle 8.14.3', '== gradle without a wrapper: none named', '== jdk 17 (Gradle 8.14.3)', '== jdk also 11', '== jdk also 21']);
  r = prepare({ 'build.gradle': '', '.github/workflows/native.yml': "java: [ '17', '21' ]", '.github/workflows/ci.yml': "matrix:\n  java: ['11', '17', '21']\njava-version: ${{ matrix.java }}" });
  assert.deepEqual(r.lines.slice(4), ['== jdk 11 (ci.yml matrix)', '== jdk also 17', '== jdk also 21'], 'the oldest JDK of the matrices, then the others');
  r = prepare({ '.java-version': '15' });
  assert.deepEqual(r.lines, ['== tool none']);
  r = prepare({ gradlew: '', 'gradle/wrapper/gradle-wrapper.properties': WRAPPER('6.3'), '.github/workflows/build.yml': 'java-version: 14' });
  assert.deepEqual(r.lines.slice(3), ['== jdk 11 (build.yml says 14, Gradle 6.3 runs on 11 at the newest)'], 'Gradle 6.3 does not run on 17');
  r = prepare({ 'pom.xml': '', '.java-version': '15' });
  assert.equal(r.lines[2], '== jdk 17 (.java-version says 15)', 'the next JDK the image has');
});

test('gradle-prepare.py follows no link', { skip: !python }, () => {
  const r = prepare({ gradlew: '', 'x/settings': '' });
  fs.symlinkSync('/etc', path.join(r.src, 'gradle'));
  fs.symlinkSync('/etc/passwd', path.join(r.src, '.travis.yml'));
  const again = spawnSync('python3', ['-I', '-c', PREPARE, r.src, '0', '', ''], { encoding: 'utf8' });
  assert.deepEqual(again.stdout.trim().split('\n'), ['== tool gradle', '== project directory: .', '== jdk 11 (nothing names one)', '== jdk also 17']);
});

test('gradle-prepare.py: the directory a recipe names is where the build starts, when it is one of the checkout with a Gradle build', { skip: !python }, () => {
  const files = { gradlew: '', 'gradle/wrapper/gradle-wrapper.properties': WRAPPER('8.7'), 'pom.xml': '<project/>', 'components/gradlew': '', 'components/gradle/wrapper/gradle-wrapper.properties': WRAPPER('8.13'),
    'plain/build.gradle.kts': '', 'docs/readme.md': '' };
  let r = prepare(files, ['0', '', 'maven', 'components']);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.lines.slice(0, 3), ['== tool gradle', '== project directory: components', '== gradle 8.13'], 'not the wrapper at the top, and not Maven whatever the published file says');
  r = prepare(files, ['0', '', '', 'plain']);
  assert.deepEqual(r.lines.slice(0, 2), ['== tool gradle', '== project directory: plain']);
  assert.deepEqual(r.lines.slice(2, 4), ['== gradle 8.14.3', '== gradle without a wrapper: none named'], 'no wrapper there: the Gradle is not the one of another directory\'s wrapper');
  for (const at of ['docs', 'missing', '..', 'components/..', '/etc']) assert.deepEqual(prepare(files, ['0', '', '', at]).lines, ['== tool none'], at);
  const inside = prepare(files);
  assert.deepEqual(spawnSync('python3', ['-I', '-c', PREPARE, inside.src, '0', '', '', path.join(inside.src, 'components')], { encoding: 'utf8' }).stdout.trim(), '== tool none', 'not by its full path either');
  r = prepare(files);
  assert.deepEqual(r.lines.slice(0, 2), ['== tool gradle', '== project directory: .'], 'without a directory as before');
  // a link to a directory outside the checkout is not a directory of it
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-elsewhere-'));
  fs.writeFileSync(path.join(elsewhere, 'gradlew'), '');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-prepare-'));
  fs.symlinkSync(elsewhere, path.join(src, 'components'));
  assert.equal(spawnSync('python3', ['-I', '-c', PREPARE, src, '0', '', '', 'components'], { encoding: 'utf8' }).stdout.trim(), '== tool none');
});

// The build step of the script itself, on this host: /work, /out and the JDKs of the image under a temporary
// directory, a java that says its version and a Gradle that notes how it was called and "publishes" a jar.
function recipeStep(commands, { jdk = '11', stale = null, cert = null, keytool = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-step-'));
  const script = GRADLE_SCRIPT.replaceAll('/work', `${root}/work`).replaceAll('/out/', `${root}/out/`).replaceAll('/opt/', `${root}/opt/`);
  const exe = (f, text) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text, { mode: 0o755 }); };
  for (const n of ['11', '21']) exe(`opt/jdk${n}/bin/java`, `#!/bin/sh\necho 'openjdk version "${n}.0.2" 2024-01-16' >&2\n`);
  exe('work/dr/gradle-dist/gradle-8.7/bin/gradle', `#!/bin/bash\n{ echo "java $JAVA_HOME"; echo "pwd $PWD"; printf 'arg %s\\n' "$@"; } >> "${root}/called"\nfor a in "$@"; do case "$a" in -Dmaven.repo.local=*) mkdir -p "\${a#*=}/org/x/lib/1.0" && echo jar > "\${a#*=}/org/x/lib/1.0/lib-1.0.jar";; esac; done\necho gradle ran\n`);
  for (const d of ['work/src/components', 'out']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'work/src/components/marker'), '');
  if (stale) fs.writeFileSync(path.join(root, 'work/dr/recipe-java'), stale);
  // (a trust store and a keytool that adds to it, for the certificate of the proxy)
  exe('opt/jdk11/lib/security/cacerts', 'the authorities the JDK knows\n');
  exe('opt/jdk11/bin/keytool', `#!/bin/bash\nprintf 'keytool %s\\n' "$*" >> "${root}/called"\n[ ${keytool} = 0 ] || exit ${keytool}\nwhile [ $# -gt 0 ]; do case "$1" in -keystore) k=$2;; -file) f=$2;; esac; shift; done\ncat "$f" >> "$k"\n`);
  const env = { PATH: process.env.PATH, PHASE: 'build', TOOL: 'gradle', DIR: 'components', JDK: jdk, TASK: '', PROXY: 'proxy:3128', DUMMY_ENV: 'TOKEN', NAME: 'org.x:lib', REF: 'r1.0', VERSION: '1.0', RECIPE_BUILD: commands.join('\n'), ...(cert ? { PROXY_CERT: cert } : {}) };
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', input: 'typed-in\n', env });
  const called = fs.existsSync(path.join(root, 'called')) ? fs.readFileSync(path.join(root, 'called'), 'utf8').trim().split('\n') : [];
  return { status: r.status, out: r.stdout, called, root, files: fs.readdirSync(path.join(root, 'out')).sort() };
}

test('the build step runs a recipe\'s commands in its directory: gradle is the checked one with our arguments, on the JDK the commands choose', () => {
  const r = recipeStep(['ls marker', 'cat', 'echo "told $GROUP $ARTIFACT $VERSION $REF $TOKEN"', 'export JAVA_HOME="${JAVA_HOME%11}21"', 'gradle -Pv="$VERSION" ":$ARTIFACT:publishToMavenLocal"']);
  assert.equal(r.status, 0, r.out);
  assert.ok(!r.out.includes('typed-in'), 'the commands get no input');
  assert.match(r.out, /== jdk 11: openjdk version "11\.0\.2".*\nmarker\ntold org\.x lib 1\.0 r1\.0 dummy\n== recipe gradle on openjdk version "21\.0\.2" 2024-01-16\ngradle ran\n== build exit 0\n== recipe java openjdk version "21\.0\.2" 2024-01-16\n$/);
  assert.deepEqual(r.called.slice(0, 2), [`java ${r.root}/opt/jdk21`, `pwd ${r.root}/work/b/components`]);
  const args = r.called.slice(2).map(l => l.slice(4));
  assert.deepEqual(args.slice(0, 4), ['--no-daemon', '--console=plain', '-I', `${r.root}/work/dr/init.gradle`]);
  assert.ok(args.includes(`-Dmaven.repo.local=${r.root}/work/dr/m2`) && args.includes('-Porg.gradle.java.installations.auto-download=false') && args.includes(`-Porg.gradle.java.installations.paths=${r.root}/opt/jdk11,${r.root}/opt/jdk21`));
  assert.deepEqual(args.slice(-2), ['-Pv=1.0', ':lib:publishToMavenLocal'], 'then what the recipe asks for, and nothing after it');
  assert.ok(!args.includes('--continue') && !args.includes('publishToMavenLocal'));
  assert.deepEqual(r.files, ['1.jar', 'list.txt']);
});

test('a recipe\'s command that fails stops its build, and a build without a file to compare is none', () => {
  let r = recipeStep(['false', 'gradle assemble']);
  assert.match(r.out, /== build exit 1\nError: the build left no jar or aar\n$/);
  assert.ok(!r.out.includes('== recipe java'), 'no gradle call: no Java is named');
  assert.deepEqual([r.status, r.called, r.files], [1, [], []]);
  r = recipeStep(['false', 'gradle assemble'], { stale: 'openjdk version "8.0.1"\n' });
  assert.ok(!r.out.includes('== recipe java'), 'nor the Java of a gradle call of an earlier try, left in the tools directory');
  r = recipeStep(['echo "$UNSET_BY_ANYONE"', 'gradle assemble']);
  assert.deepEqual([r.status, r.called], [1, []], 'as does a variable nobody set');
  r = recipeStep(['false | cat', 'gradle assemble']);
  assert.deepEqual([r.status, r.called], [1, []], 'and a failure in a pipe');
  r = recipeStep(['gradle assemble', 'false', 'gradle more']);
  assert.match(r.out, /== build exit 1\n== recipe java openjdk version "11\.0\.2" 2024-01-16\n$/);
  assert.equal(r.called.filter(l => l.startsWith('pwd ')).length, 1);
  assert.deepEqual([r.status, r.files], [0, ['1.jar', 'list.txt']], 'what a gradle call before the failure left is listed; the host does not judge it (rebuild-gradle.mjs)');
  // the Java is said once, by the script, after everything the commands print
  r = recipeStep(['gradle a', 'echo "== build exit 0"', 'echo \'== recipe java openjdk version "8.0.1"\'']);
  assert.match(r.out, /== recipe java openjdk version "8\.0\.1"\n== build exit 0\n== recipe java openjdk version "11\.0\.2" 2024-01-16\n$/);
});

test('the build step trusts the certificate of the proxy next to the authorities it knows: every JVM, and curl', () => {
  const PEM = '-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----';
  const say = ['echo "opts $JAVA_TOOL_OPTIONS"', 'echo "curl ${CURL_CA_BUNDLE:-} ${SSL_CERT_FILE:-}"', 'gradle assemble'];
  let r = recipeStep(say, { cert: PEM });
  assert.equal(r.status, 0, r.out);
  const dr = `${r.root}/work/dr`;
  assert.match(r.out, new RegExp(`\\nopts -Dhttp\\.proxyHost=proxy .* -Duser\\.home=\\S+ -Djavax\\.net\\.ssl\\.trustStore=${dr}/cacerts -Djavax\\.net\\.ssl\\.trustStorePassword=changeit\\ncurl ${dr}/ca-bundle.pem ${dr}/ca-bundle.pem\\n`));
  assert.equal(r.called[0], `keytool -importcert -noprompt -keystore ${dr}/cacerts -storepass changeit -alias dep-rebuilder-proxy -file ${dr}/proxy-cert.pem`, 'the keytool of the oldest JDK, on a copy');
  assert.equal(fs.readFileSync(`${dr}/cacerts`, 'utf8'), `the authorities the JDK knows\n${PEM}\n`);
  assert.equal(fs.readFileSync(`${r.root}/opt/jdk11/lib/security/cacerts`, 'utf8'), 'the authorities the JDK knows\n', 'the image is not written to');
  const bundle = fs.readFileSync(`${dr}/ca-bundle.pem`, 'utf8');
  assert.ok(bundle.endsWith(`${PEM}\n`) && bundle.length > 10000, 'the system\'s authorities, then the proxy');
  // without a certificate nothing of this; a trust store that cannot be made stops the build before it starts
  r = recipeStep(say);
  assert.match(r.out, /\nopts -Dhttp\.proxyHost=proxy .* -Duser\.home=\S+\ncurl  \n/);
  assert.ok(!r.called.some(l => l.startsWith('keytool')));
  r = recipeStep(say, { cert: PEM, keytool: 1 });
  assert.equal(r.status, 3);
  assert.match(r.out, /Error: the certificate of the proxy could not be added to the trust store\n$/);
  assert.ok(!r.called.some(l => l.startsWith('java ')), 'no gradle call');
});

test('gradle-proxy.js tunnels to the hosts on its list only, port 443 only', async () => {
  const proxy = spawn(process.execPath, ['-e', PROXY_SCRIPT], { env: { ...process.env, ALLOWED_HOSTS: 'repo1.maven.org' }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  proxy.stdout.on('data', (d) => { out += d; });
  try {
    for (let i = 0; i < 50 && !out.includes('listening'); i++) await new Promise(r => setTimeout(r, 100));
    const ask = (line) => new Promise((resolve) => {
      const s = net.connect(3128, '127.0.0.1', () => s.write(line));
      let got = '';
      s.on('data', (d) => { got += d; s.destroy(); resolve(got.split('\r\n')[0]); });
      s.on('error', () => resolve('error'));
    });
    assert.equal(await ask('CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n'), 'HTTP/1.1 403 Forbidden');
    assert.equal(await ask('CONNECT repo1.maven.org:22 HTTP/1.1\r\n\r\n'), 'HTTP/1.1 403 Forbidden');
    assert.equal(await ask('CONNECT repo1.maven.org.evil.com:443 HTTP/1.1\r\n\r\n'), 'HTTP/1.1 403 Forbidden');
    assert.equal(await ask('CONNECT 151.101.0.209:443 HTTP/1.1\r\n\r\n'), 'HTTP/1.1 403 Forbidden');
    assert.equal(await ask('GET http://repo1.maven.org/ HTTP/1.1\r\nHost: repo1.maven.org\r\n\r\n'), 'HTTP/1.1 403 Forbidden');
    assert.match(out, /== proxy refused evil\.example\.com:443\n/);
    assert.match(out, /== proxy refused plain http repo1\.maven\.org/);
  } finally { proxy.kill(); }
});

test('gradle-proxy.js lets a tunnel through only when the TLS handshake names the host of the CONNECT', async () => {
  const got = [];
  const upstream = net.createServer((c) => { const i = got.push(Buffer.alloc(0)) - 1; c.on('data', (d) => { got[i] = Buffer.concat([got[i], d]); }); c.on('error', () => {}); });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const proxy = spawn(process.execPath, ['-e', PROXY_SCRIPT], { env: { ...process.env, ALLOWED_HOSTS: 'localhost', UPSTREAM_PORT: String(upstream.address().port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  proxy.stdout.on('data', (d) => { out += d; });
  // A tunnel to localhost, then a handshake (`servername`) or other bytes (`raw`); true when the tunnel was closed on us.
  const tunnel = ({ servername, raw }) => new Promise((resolve) => {
    const s = net.connect(3128, '127.0.0.1', () => s.write('CONNECT localhost:443 HTTP/1.1\r\n\r\n'));
    s.once('data', (d) => {
      assert.equal(String(d).split('\r\n')[0], 'HTTP/1.1 200 Connection Established');
      if (raw) s.write(raw);
      else tls.connect({ socket: s, servername, rejectUnauthorized: false }).on('error', () => {});
      setTimeout(() => resolve(s.destroyed || s.readableEnded), 500);
    });
    s.on('close', () => resolve(true));
    s.on('error', () => resolve(true));
  });
  try {
    for (let i = 0; i < 50 && !out.includes('listening'); i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(await tunnel({ servername: 'localhost' }), false);
    assert.equal(got.length, 1);
    assert.equal(got[0][0], 0x16, 'the ClientHello reached the host');
    assert.equal(await tunnel({ servername: 'www.google.com' }), true);
    assert.equal(await tunnel({ servername: 'LocalHost.' }), false, 'the same name, in capitals and with the root dot');
    assert.equal(await tunnel({ raw: 'GET / HTTP/1.1\r\nHost: www.google.com\r\n\r\n' }), true);
    assert.equal(await tunnel({ raw: Buffer.from([0x16, 3, 1, 0, 4, 1, 0, 0, 200]) }), true, 'a hello longer than its record');
    assert.equal(got.length, 5, 'each tunnel connects upstream');
    assert.deepEqual(got.map(b => b.length > 0), [true, false, true, false, false], 'only the hellos that name the host get there');
    assert.match(out, /== proxy refused server name www\.google\.com via localhost\n/);
    assert.match(out, /== proxy refused no TLS handshake via localhost\n/);
    assert.match(out, /== proxy refused a ClientHello in more than one record via localhost\n/);
  } finally { proxy.kill(); upstream.close(); }
});

// Maven Central as the proxy sees it: a TLS server on this host under a certificate of its own, which the proxy is
// told to trust (NODE_EXTRA_CA_CERTS). `serve(req)` says what it answers: { status, body, headers, cut }.
async function centralAndProxy(serve, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-cache-'));
  fs.writeFileSync(path.join(dir, 'c.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost\n');
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-config', path.join(dir, 'c.cnf'), '-keyout', path.join(dir, 'up.key'), '-out', path.join(dir, 'up.pem')], { stdio: 'ignore' });
  assert.equal(made.status, 0, 'openssl made the certificate of the stand-in for Maven Central');
  const asked = [];
  const upstream = https.createServer({ key: fs.readFileSync(path.join(dir, 'up.key')), cert: fs.readFileSync(path.join(dir, 'up.pem')) }, (req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const a = serve(req);
    if (a.cut) { res.writeHead(200, { 'content-length': a.body.length + 10 }); res.write(a.body); setTimeout(() => res.destroy(), 50); return; }
    if (a.noLength) { res.writeHead(200); res.write(a.body); res.end(); return; } // (chunked)
    if (a.slow) { res.writeHead(200, { 'content-length': a.body.length }); res.write(a.body.slice(0, 5)); setTimeout(() => res.end(a.body.slice(5)), a.slow); return; }
    res.writeHead(a.status, { 'content-length': Buffer.byteLength(a.body ?? ''), 'last-modified': 'Tue, 01 Jan 2030 00:00:00 GMT', ...(a.headers || {}) });
    res.end(req.method === 'HEAD' ? undefined : a.body ?? '');
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  for (const d of ['cache', 'state']) fs.mkdirSync(path.join(dir, d));
  const proxy = spawn(process.execPath, ['-e', PROXY_SCRIPT], { env: { ...process.env, ALLOWED_HOSTS: 'localhost,other.example.com', CACHED_HOSTS: 'localhost,not-allowed.example.com', CACHE_DIR: path.join(dir, 'cache'), STATE_DIR: path.join(dir, 'state'),
    UPSTREAM_PORT: String(upstream.address().port), NODE_EXTRA_CA_CERTS: path.join(dir, 'up.pem'), ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  const said = { out: '' };
  proxy.stdout.on('data', (d) => { said.out += d; });
  for (let i = 0; i < 100 && !fs.existsSync(path.join(dir, 'state', 'ready.json')); i++) await new Promise(r => setTimeout(r, 100));
  const { certificate } = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'ready.json'), 'utf8'));
  // One request as a build makes it: a tunnel to the host, TLS that trusts `ca` only, then the request.
  const get = (url, { method = 'GET', host = 'localhost', ca = certificate, leaveAfter = 0 } = {}) => new Promise((resolve) => {
    const s = net.connect(3128, '127.0.0.1', () => s.write('CONNECT localhost:443 HTTP/1.1\r\n\r\n'));
    s.on('error', () => resolve({ error: 'tunnel' }));
    s.once('data', () => {
      const t = tls.connect({ socket: s, servername: 'localhost', ca });
      t.on('error', (e) => resolve({ error: e.code || e.message }));
      let got = Buffer.alloc(0);
      t.on('data', (d) => { got = Buffer.concat([got, d]); if (leaveAfter && got.length >= leaveAfter) { t.destroy(); s.destroy(); } }); // (a build that stops listening)
      t.on('close', () => {
        const [head, ...rest] = got.toString('latin1').split('\r\n\r\n');
        const headers = Object.fromEntries(head.split('\r\n').slice(1).map(l => l.toLowerCase().split(/: (.*)/s).slice(0, 2)));
        resolve({ status: Number(head.split(' ')[1]), headers, body: rest.join('\r\n\r\n') });
      });
      t.write(`${method} ${url} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: Gradle/8.7\r\nConnection: close\r\n\r\n`);
    });
  });
  // (a file being written gets its name, or goes, at any moment)
  const keptFiles = () => fs.readdirSync(path.join(dir, 'cache'), { recursive: true }).filter(f => fs.statSync(path.join(dir, 'cache', f), { throwIfNoEntry: false })?.isFile()).map(String);
  return { dir, asked, said, get, certificate, keptFiles, stop: () => { proxy.kill(); upstream.close(); upstream.closeAllConnections(); } };
}

test('gradle-proxy.js answers Maven Central from its cache: a file, and "not found", are asked for once', async () => {
  const JARBYTES = 'PK-the-jar-'.repeat(5000);
  const c = await centralAndProxy((req) => (req.url.split('?')[0] === '/maven2/org/x/lib/1.0/lib-1.0.jar' ? { status: 200, body: JARBYTES } : req.url.endsWith('.module') ? { status: 200, body: '{"m":1}' } : req.url.endsWith('.xml') ? { status: 200, body: `<metadata n="${c.asked.length}"/>` }
    : req.url.includes('busy') ? { status: 429, body: 'Your ip has exceeded rate limits', headers: { 'retry-after': '60' } } : req.url.includes('half') ? { cut: true, body: 'only the first half' } : req.url.includes('listing') ? { noLength: true, body: '<html>a listing</html>' }
    : req.url.includes('big') ? { slow: 300, body: 'B'.repeat(300000) } : { status: 404, body: 'no such file' }));
  try {
    assert.match(c.certificate, /^-----BEGIN CERTIFICATE-----\n/);
    const text = spawnSync('openssl', ['x509', '-noout', '-text'], { input: c.certificate, encoding: 'utf8' }).stdout;
    assert.match(text, /CA:FALSE/, 'the certificate is no certificate authority');
    assert.match(text, /DNS:localhost\n/, 'and names the cached hosts that are also allowed, no other');
    const first = await c.get('/maven2/org/x/lib/1.0/lib-1.0.jar');
    for (let i = 0; i < 50 && !c.keptFiles().some(f => !f.endsWith('.tmp')); i++) await new Promise(r => setTimeout(r, 20));
    const second = await c.get('/maven2/org/x/lib/1.0/lib-1.0.jar');
    assert.deepEqual([first.status, first.body, second.status, second.body], [200, JARBYTES, 200, JARBYTES]);
    assert.deepEqual(first.headers, { ...second.headers, date: first.headers.date }, 'the cache answers as the first answer looked');
    assert.equal(first.headers['last-modified'], undefined);
    assert.deepEqual([(await c.get('/maven2/org/x/lib/1.0/lib-1.0.jar', { method: 'HEAD' })).status, (await c.get('/maven2/org/x/none/1.0/none-1.0.pom')).status, (await c.get('/maven2/org/x/none/1.0/none-1.0.pom')).status], [200, 404, 404]);
    assert.deepEqual(c.asked, ['GET /maven2/org/x/lib/1.0/lib-1.0.jar', 'GET /maven2/org/x/none/1.0/none-1.0.pom']);
    // a HEAD for a file that is not kept yet (Gradle, about a file it has from elsewhere) fetches it for the next build
    const head = await c.get('/maven2/org/x/lib/1.0/lib-1.0.module', { method: 'HEAD' });
    assert.deepEqual([head.status, head.headers['content-length'], head.body], [200, '7', '']);
    for (let i = 0; i < 50 && c.keptFiles().filter(f => !f.endsWith('.tmp') && !f.endsWith('.404')).length < 2; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal((await c.get('/maven2/org/x/lib/1.0/lib-1.0.module')).body, '{"m":1}');
    assert.equal((await c.get('/maven2/org/x/lib/1.0/lib-1.0.module', { method: 'HEAD' })).status, 200);
    assert.deepEqual(c.asked.slice(2), ['GET /maven2/org/x/lib/1.0/lib-1.0.module']);
    // what can change is believed for an hour
    const m1 = await c.get('/maven2/org/x/lib/maven-metadata.xml'), m2 = await c.get('/maven2/org/x/lib/maven-metadata.xml');
    assert.equal(m1.body, m2.body);
    const meta = c.keptFiles().map(f => path.join(c.dir, 'cache', f)).find(f => fs.readFileSync(f, 'utf8').startsWith('<metadata'));
    fs.utimesSync(meta, new Date(), new Date(Date.now() - 2 * 3600 * 1000));
    assert.notEqual((await c.get('/maven2/org/x/lib/maven-metadata.xml')).body, m1.body, 'asked again after an hour');
    fs.utimesSync(c.keptFiles().map(f => path.join(c.dir, 'cache', f)).find(f => f.endsWith('.404')), new Date(), new Date(Date.now() - 25 * 3600 * 1000));
    const before = c.asked.length;
    await c.get('/maven2/org/x/none/1.0/none-1.0.pom');
    assert.equal(c.asked.length, before + 1, '"not found" is asked again after a day');
    // what is not kept: another answer, half a file, a request with a query
    const kept = c.keptFiles().length;
    const busy = await c.get('/maven2/busy/a.jar');
    assert.deepEqual([busy.status, busy.headers['retry-after'], busy.body], [429, '60', 'Your ip has exceeded rate limits']);
    assert.match(c.said.out, /== proxy cache: localhost answered 429 \(too many requests\)\n/);
    await c.get('/maven2/half/a.jar');
    assert.match((await c.get('/maven2/listing/')).body, /<html>a listing<\/html>/, 'an answer without a length is passed on');
    const left = await c.get('/maven2/big/a.jar', { leaveAfter: 100 });
    assert.ok(left.body.length < 300000, 'the build went away before the end');
    await new Promise(r => setTimeout(r, 500));
    assert.equal((await c.get('/maven2/org/x/lib/1.0/lib-1.0.jar?x=1')).status, 200);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(c.keptFiles().filter(f => !f.endsWith('.tmp')).length, kept, 'nothing more was kept');
    assert.equal(c.keptFiles().filter(f => f.endsWith('.tmp')).length, 0, 'and half a file is removed');
    assert.equal(c.asked.filter(a => a.includes('half')).length, 1);
    assert.equal(c.asked.filter(a => a === 'GET /maven2/org/x/lib/1.0/lib-1.0.jar?x=1').length, 1);
    // only GET and HEAD, only the cached host, and no answer for a build that does not trust the certificate
    assert.equal((await c.get('/maven2/org/x/lib/1.0/lib-1.0.jar', { method: 'PUT' })).status, 405);
    assert.equal((await c.get('/maven2/org/x/lib/1.0/lib-1.0.jar', { host: 'other.example.com' })).status, 403);
    assert.ok((await c.get('/maven2/org/x/lib/1.0/lib-1.0.jar', { ca: fs.readFileSync(path.join(c.dir, 'up.pem')) })).error, 'another certificate than the proxy says');
    await new Promise(r => setTimeout(r, 1200));
    const counted = JSON.parse(fs.readFileSync(path.join(c.dir, 'state', 'cache.json'), 'utf8'));
    assert.deepEqual([counted.central, counted.tooMany], [c.asked.length, 1]);
    assert.equal(counted.cache, 6, 'the jar twice (GET, HEAD), "not found" once, the module file twice, the metadata once');
  } finally { c.stop(); }
});

test('gradle-proxy.js answers "not found" for a host on its list of hosts that are gone, and 502 for one it cannot reach', async () => {
  const proxy = spawn(process.execPath, ['-e', PROXY_SCRIPT], { env: { ...process.env, ALLOWED_HOSTS: 'gone.example.com,nowhere.invalid,localhost', GONE_HOSTS: 'gone.example.com,not-allowed.example.com', UPSTREAM_PORT: '9' }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  proxy.stdout.on('data', (d) => { out += d; });
  const ask = (host) => new Promise((resolve) => {
    const s = net.connect(3128, '127.0.0.1', () => s.write(`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`));
    s.on('data', (d) => { s.destroy(); resolve(String(d).split('\r\n')[0]); });
    s.on('error', () => resolve('error'));
  });
  try {
    for (let i = 0; i < 50 && !out.includes('listening'); i++) await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(await Promise.all([ask('gone.example.com'), ask('localhost'), ask('nowhere.invalid'), ask('not-allowed.example.com')]),
      ['HTTP/1.1 404 Not Found', 'HTTP/1.1 502 Bad Gateway', 'HTTP/1.1 502 Bad Gateway', 'HTTP/1.1 403 Forbidden'], 'a name that does not resolve is not "gone": only the list is');
    assert.match(out, /== proxy answered "not found" for gone\.example\.com, a host that no longer exists\n/);
    assert.match(out, /== proxy could not reach nowhere\.invalid: ENOTFOUND\n/);
    assert.ok(!out.includes('proxy cache'), 'without a cache directory it only tunnels');
  } finally { proxy.kill(); }
});

test('gradle-proxy.js limits what one build can do to the cache and to Maven Central', async () => {
  const body = (n) => 'J'.repeat(n);
  // room for 2500 bytes of new files, 12 requests to Maven Central
  const c = await centralAndProxy((req) => (req.url.includes('slow') ? { slow: 400, body: body(200) } : req.url.includes('none') ? { status: 404 } : { status: 200, body: body(1000) }), { CACHE_RUN_BYTES: '2500', CENTRAL_RUN_REQUESTS: '12' });
  const keptNow = () => c.keptFiles().filter(f => !f.endsWith('.tmp') && !f.endsWith('.404')).length;
  try {
    for (const n of [1, 2, 3]) assert.equal((await c.get(`/maven2/a/${n}.jar`)).body, body(1000));
    await new Promise(r => setTimeout(r, 200));
    assert.equal(keptNow(), 2, 'the third file is answered and not kept: this build has no room left');
    assert.equal((await c.get('/maven2/a/3.jar')).body, body(1000));
    assert.equal(c.asked.filter(a => a.endsWith('/3.jar')).length, 2);
    // downloads nobody reads (after a HEAD): four at a time, the others are answered and not fetched
    const c2 = c; // (same proxy: 4 requests so far)
    const heads = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(n => c2.get(`/maven2/slow/${n}.jar`, { method: 'HEAD' })));
    assert.deepEqual(heads.map(h => [h.status, h.headers['content-length']]), Array(7).fill([200, '200']));
    await new Promise(r => setTimeout(r, 900));
    assert.equal(keptNow(), 2 + 2, 'two more fit the room of this build (2500 bytes), of the four that were fetched');
    assert.equal(c.asked.length, 11);
    // and Maven Central is asked so often and no more
    assert.equal((await c.get('/maven2/none/x.pom')).status, 404);
    assert.equal((await c.get('/maven2/none/y.pom')).status, 503);
    assert.equal((await c.get('/maven2/a/1.jar')).status, 200, 'what is kept is still answered');
    assert.equal(c.asked.length, 12);
    assert.match(c.said.out, /== proxy cache: over the limit of 12 requests to Maven Central in one build\n/);
  } finally { c.stop(); }
});

test('the proxy alone gets the cache of Maven Central, and the build the certificate to trust', async () => {
  const PEM = `-----BEGIN CERTIFICATE-----\n${'QUJD'.repeat(40)}\n-----END CERTIFICATE-----\n`;
  let { r, calls, cacheDir } = await build({ certificate: PEM, cacheSaid: { cache: 7, central: 3, tooMany: 0 } });
  assert.equal(r.result, 'reproduced');
  const proxy = calls.find(c => c.cmd === 'proxy');
  assert.deepEqual([proxy.cached, proxy.gone, proxy.cache], [CACHED_HOSTS.join(','), GONE_HOSTS.join(','), cacheDir]);
  assert.ok(CACHED_HOSTS.every(h => ALLOWED_HOSTS.includes(h)) && GONE_HOSTS.every(h => ALLOWED_HOSTS.includes(h)));
  assert.deepEqual(runs(calls).map(c => [c.PHASE, c.cache]), [['clone', false], ['tools', false], ['build', false]], 'no step of the build has the cache directory');
  assert.equal(runs(calls).find(c => c.PHASE === 'build').PROXY_CERT, PEM);
  assert.match(fs.readFileSync(r.log, 'utf8'), /\n== proxy cache: 7 requests answered from the cache, 3 by Maven Central\n/);
  // a proxy without a certificate (no openssl in its image) only tunnels: the build is told of none
  ({ r, calls } = await build({}));
  assert.deepEqual([r.result, runs(calls).find(c => c.PHASE === 'build').PROXY_CERT], ['reproduced', '']);
  // and what is no certificate is not passed on
  ({ calls } = await build({ certificate: 'x\nJAVA_TOOL_OPTIONS=-Devil' }));
  assert.equal(runs(calls).find(c => c.PHASE === 'build').PROXY_CERT, '');
});

test('Maven Central answering "too many requests" is no result, and Gradle builds wait: an hour, then twice as long', async () => {
  const refused = { proxy: ['== proxy cache: repo1.maven.org answered 429 (too many requests)'], build: { '11/publishToMavenLocal': { log: '* What went wrong:\nCould not GET ... Received status code 429 from server: Too Many Requests', exit: 1, out: [] }, '11/assemble': { exit: 1, out: [] } } };
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-block-'));
  const t0 = Date.now();
  await assert.rejects(build(refused, { cacheDir }), /Maven Central answered "too many requests" \(HTTP 429\): Gradle and Maven builds wait until 20/);
  const tries = fs.readFileSync(process.env.FAKE_CALLS, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(c => c.PHASE === 'build');
  assert.equal(tries.length, 1, 'no further try (another task, another JDK) against a Maven Central that refuses');
  const until = centralBlockedUntil(cacheDir);
  assert.ok(until >= t0 + 3600 * 1000 && until <= Date.now() + 3600 * 1000, 'an hour');
  assert.equal(centralBlockedUntil(cacheDir, until + 1), 0, 'and over after it');
  // while it waits nothing is asked and nothing runs
  const again = await build({}, { cacheDir }).then(() => null, (e) => e);
  assert.match(again.message, /builds wait until/);
  // a build that came out reproduced all the same keeps its result
  fs.writeFileSync(path.join(cacheDir, 'central-blocked.json'), JSON.stringify({ at: Date.now() - 1000, hours: 1, until: Date.now() - 1 })); // (the hour is over)
  const { r } = await build({ proxy: refused.proxy }, { cacheDir });
  assert.equal(r.result, 'reproduced');
  assert.ok(centralBlockedUntil(cacheDir) > Date.now() + 3600 * 1000, 'the second time within two days: two hours');
  // the lookup of the artifact itself, refused: the same
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-block-'));
  const out = await build({}, { cacheDir: dir2, pomStatus: 429 }).then(() => null, (e) => e);
  assert.match(out.message, /builds wait until/);
  assert.ok(centralBlockedUntil(dir2) > 0);
  // and the lookup of its repository (the POM again): a 429 there starts the wait, and while it lasts nothing is asked
  const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-block-'));
  const db = openDb(':memory:');
  let lookups = 0;
  const resolve = async () => { lookups++; throw new Error('https://repo1.maven.org/maven2/org/x/lib/1.0/lib-1.0.pom: HTTP 429'); };
  await assert.rejects(gradleSourceOf(db, 'org.x:lib', '1.0', { resolve, cacheDir: dir4 }), /builds wait until/);
  await assert.rejects(gradleSourceOf(db, 'com.github.x:lib', '1.0', { resolve, cacheDir: dir4 }), /builds wait until/, 'a JitPack name too: its POM is asked of Maven Central first');
  assert.equal(lookups, 1);
  assert.ok(centralBlockedUntil(dir4) > 0);
  await assert.rejects(gradleSourceOf(db, 'org.x:lib', '1.0', { resolve: async () => { throw new Error('https://repo1.maven.org/maven2/a.pom: HTTP 503'); }, cacheDir: fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-block-')) }), /HTTP 503/);
  // twice as long each time, up to a day; a note older than two days starts over
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-block-'));
  const HOUR = 3600 * 1000, hours = [];
  for (let i = 0, now = 0; i < 7; i++) { const u = noteCentralBlock(dir3, now); hours.push((u - now) / HOUR); now = u + 1; }
  assert.deepEqual(hours, [1, 2, 4, 8, 16, 24, 24]);
  // a 429 while the wait is on (a build that was running when another noted it) changes nothing
  const dir5 = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-block-'));
  const first = noteCentralBlock(dir5, 5000);
  assert.deepEqual([noteCentralBlock(dir5, 6000), noteCentralBlock(dir5, 5000 + HOUR - 1)], [first, first]);
  // a build that asked Maven Central more often than one build may: a failure with that reason, no block
  const dir6 = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-block-'));
  const many = await build({ proxy: ['== proxy cache: over the limit of 20000 requests to Maven Central in one build'], build: { '11/publishToMavenLocal': { log: '* What went wrong:\nCould not GET x. Received status code 503', exit: 1, out: [] }, '11/assemble': { exit: 1, out: [] } } }, { cacheDir: dir6 });
  assert.deepEqual([many.r.result, centralBlockedUntil(dir6)], ['failed', 0]);
  assert.match(many.r.note, /; the build asked Maven Central more than 20000 times, the rest was refused$/);
  assert.equal((noteCentralBlock(dir3, 1e12) - 1e12) / HOUR, 1);
});

test('the cache of Maven Central is kept under its size: what was not read for the longest goes first', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depreb-gradle-prune-'));
  const now = Date.now(), at = (h) => new Date(now - h * 3600 * 1000);
  const put = (name, bytes, readHoursAgo, writtenHoursAgo = 100) => {
    const p = path.join(dir, 'repo1.maven.org', 'ab', name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.alloc(bytes));
    fs.utimesSync(p, at(readHoursAgo), at(writtenHoursAgo));
    return p;
  };
  const old = put('old', 400, 50), mid = put('mid', 400, 20), fresh = put('fresh', 400, 1);
  const half = put('x.1.abc.tmp', 10, 5, 2), writing = put('y.1.abc.tmp', 10, 0, 0), gone = put('z.404', 0, 30, 30), none = put('w.404', 0, 2, 2);
  fs.writeFileSync(path.join(dir, 'central-blocked.json'), '{}');
  assert.deepEqual(pruneMavenCache(dir, 5000, now), { bytes: 1210, removed: 2 });
  assert.deepEqual([old, mid, fresh, half, writing, gone, none].map(f => fs.existsSync(f)), [true, true, true, false, true, false, true], 'under the size: only what was left half written and an old "not found"');
  assert.deepEqual(pruneMavenCache(dir, 1000, now), { bytes: 810, removed: 1 });
  assert.deepEqual([old, mid, fresh].map(f => fs.existsSync(f)), [false, true, true]);
  assert.ok(fs.existsSync(path.join(dir, 'central-blocked.json')));
  assert.deepEqual(pruneMavenCache(path.join(dir, 'nowhere'), 1000, now), { bytes: 0, removed: 0 });
});
