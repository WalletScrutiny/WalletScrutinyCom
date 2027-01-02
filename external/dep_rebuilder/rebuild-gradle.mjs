// Rebuild one Maven artifact (the export's `gradle` rows, group:artifact) in the sandbox and compare it with the
// jar or aar the Maven repository serves. Which repository: the first of Maven Central, Google's and JitPack that
// has the version's POM (as sourceRepos.mjs reads it); which file: the one its POM's packaging names.
// A Maven artifact does not name the commit it was built from: the repository is the one the POM names, the
// commit the tag of the version. The build is the repository's own, Gradle (the version its wrapper names) or
// Maven, run by gradle-sandbox.sh. Unlike npm, cargo and pip, that build cannot be split into a download with a
// network and a build without: Gradle runs the build scripts to know what to download. So the build step has a
// network of its own whose only way out is a proxy that lets through Maven repositories (gradle-proxy.js).
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { failureLine, CLONE_IMAGE } from '../source_analysis/rebuildNpm.mjs';
import { resolveRepo } from '../source_analysis/sourceRepos.mjs';
import { lsRemoteTags } from '../source_analysis/sourceIdentity.mjs';
import { sandboxArgs, runPhase, removeTree, CONTAINER_CLI, LIMITS } from './sandbox.mjs';
import { DATA_DIR } from './db.mjs';
import { boundedLog } from './rebuild.mjs';
import { zipFiles, pipTag, pipDiffNote } from './rebuild-pip.mjs';

const inlined = (file) => {
  const text = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  if (text.includes("'")) throw new Error(`${file} must not contain a single quote: it is passed in single quotes`);
  return text;
};
// The repositories sourceRepos.mjs reads a POM from, in its order (not imported: build scripts pin that file's hash).
const MAVEN_BASES = ['https://repo1.maven.org/maven2', 'https://dl.google.com/dl/android/maven2', 'https://jitpack.io'];
export const GRADLE_SCRIPT = fs.readFileSync(new URL('./gradle-sandbox.sh', import.meta.url), 'utf8').replace('__GRADLE_PREPARE__', () => inlined('./gradle-prepare.py'));
export const PROXY_SCRIPT = fs.readFileSync(new URL('./gradle-proxy.js', import.meta.url), 'utf8'); // (to the container as an environment variable)
// The JDKs and Maven (config/dep-rebuilder-jdk.Containerfile); built on the host, see README "Maven and Gradle".
export const GRADLE_IMAGE = process.env.DEP_REBUILDER_GRADLE_IMAGE || 'localhost/dep-rebuilder-jdk:1';
// What the build step can reach through the proxy: Maven repositories, the Android SDK (dl.google.com) and Kotlin/Native's compiler.
// (redirector.kotlinlang.org: the Maven repository of Kotlin's development builds, which a Compose 1.9 build asks for
// its compiler plugin; it answers with a redirect to the CloudFront name after it.)
export const ALLOWED_HOSTS = ['repo1.maven.org', 'repo.maven.apache.org', 'dl.google.com', 'maven.google.com', 'plugins.gradle.org', 'plugins-artifacts.gradle.org',
  'jitpack.io', 'jcenter.bintray.com', 'oss.sonatype.org', 's01.oss.sonatype.org', 'central.sonatype.com', 'repo.gradle.org',
  'maven.pkg.jetbrains.space', 'packages.jetbrains.team', 'cache-redirector.jetbrains.com', 'download.jetbrains.com', 'download-cdn.jetbrains.com',
  'redirector.kotlinlang.org', 'db2uklzeiyqq6.cloudfront.net'];
// Maven Central under its two names: the proxy answers these from a cache (gradle-proxy.js). Maven Central blocks an
// address that downloads too much (HTTP 429), and every build starts with empty caches of its own.
export const CACHED_HOSTS = ['repo1.maven.org', 'repo.maven.apache.org'];
// Hosts of the list that no longer exist: the proxy answers "not found" for them, so that Gradle goes on to the next
// repository of a build that still names one (Compose 1.9 lists maven.pkg.jetbrains.space before the repository that
// has its compiler), as it does without a proxy. A 502 would end the build.
export const GONE_HOSTS = ['maven.pkg.jetbrains.space'];
export const MAVEN_CACHE_DIR = process.env.DEP_REBUILDER_MAVEN_CACHE || path.join(DATA_DIR, 'maven-cache');
const MAVEN_CACHE_BYTES = Number(process.env.DEP_REBUILDER_MAVEN_CACHE_GB || 20) * 2 ** 30;
const HOUR = 3600 * 1000;
// A Gradle build is a bigger thing than a package's: more memory, disk (its caches and the Android SDK) and time.
export const GRADLE_LIMITS = {
  ...LIMITS,
  memory: process.env.DEP_REBUILDER_GRADLE_MEMORY || '12g', // (8 GB: Kotlin multiplatform builds lost their Gradle daemon)
  cpus: process.env.DEP_REBUILDER_GRADLE_CPUS || '4',
  diskBytes: Number(process.env.DEP_REBUILDER_GRADLE_DISK_GB || 20) * 2 ** 30,
  phaseMs: Number(process.env.DEP_REBUILDER_GRADLE_PHASE_MIN || 45) * 60 * 1000,
};
export const RECIPE_SANDBOX = 'clone+tools: network, no code of the repository runs; build: the recipe\'s commands, only Maven repositories, through a proxy';
const MAX_FILE_BYTES = 256 * 2 ** 20;
const MAX_OUTPUTS = 400;
const MAX_ARTIFACT_BYTES = 1024 * 2 ** 20; // a jar or aar unpacked, the jars inside an aar included
const JDKS = [8, 11, 17, 21, 25]; // of the image
/** Whether the image of the build is on this host. It is built there (README, "Maven and Gradle"), not pulled: without it every build would fail the same way. */
export const gradleImageExists = (cli = CONTAINER_CLI) => spawnSync(cli, ['image', 'inspect', GRADLE_IMAGE], { stdio: 'ignore' }).status === 0;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const isCommit = (c) => typeof c === 'string' && /^[0-9a-f]{40}$/.test(c);
const plainPath = (d) => typeof d === 'string' && /^[\w.@/+-]+$/.test(d) && !d.split('/').includes('..') && !d.startsWith('/');
// Name and version end up in addresses, in file names and in the sandbox's environment.
export const isGradleName = (n) => typeof n === 'string' && /^[A-Za-z0-9][\w.-]{0,150}:[A-Za-z0-9][\w.-]{0,150}$/.test(n);
export const isGradleVersion = (v) => typeof v === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}(@(jar|aar))?$/.test(v) && !v.includes('..');

const xmlTag = (xml, name) => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xml)?.[1] ?? null;
/**
 * Where the artifact is and what it is: { base, ext, url, sha1 } (sha1 as the repository publishes it, none from JitPack), or
 * { none: why }. The version may end in @aar or @jar, as Gradle writes a dependency on one file of a version.
 */
export async function findArtifact(name, version, fetchImpl = fetch) {
  const [group, artifact] = name.split(':');
  const [v, asked] = version.split('@');
  const dir = `${group.replace(/\./g, '/')}/${artifact}/${v}`;
  const get = async (url) => {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(60000), headers: { 'user-agent': 'walletscrutiny-dep-rebuilder' } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return r;
  };
  for (const base of MAVEN_BASES) {
    const pom = await get(`${base}/${dir}/${artifact}-${v}.pom`);
    if (!pom) continue;
    const xml = (await pom.text()).replace(/<!--[\s\S]*?-->/g, '').replace(/<(parent|dependencies|dependencyManagement|build|profiles)>[\s\S]*?<\/\1>/g, '');
    const packaging = asked || xmlTag(xml, 'packaging') || 'jar';
    const ext = packaging === 'aar' ? 'aar' : ['jar', 'bundle', 'maven-plugin', 'eclipse-plugin'].includes(packaging) ? 'jar' : null;
    if (!ext) return { none: `The version is packaged as ${String(packaging).replace(/[^\w.-]/g, '?').slice(0, 30)}, not as a jar or aar` };
    const url = `${base}/${dir}/${artifact}-${v}.${ext}`;
    // (JitPack's .sha1 can be of an earlier build of the same version: com.github.komputing.kethereum:bip32:0.86.0)
    const sum = base === 'https://jitpack.io' ? null : await get(`${url}.sha1`);
    const sha1 = sum ? /^[0-9a-f]{40}/.exec((await sum.text()).trim().toLowerCase())?.[0] ?? null : null;
    return { base, ext, url, sha1 };
  }
  return { none: 'Not in Maven Central, Google\'s Maven repository or JitPack' };
}

/**
 * The files of a jar or aar as Map path → content. A jar inside an aar (classes.jar, libs/*.jar) is read as
 * files of its own, under "classes.jar!/path": a jar packed again carries the time it was packed. Throws when
 * all of it together is more than `maxBytes`.
 */
export function artifactFiles(buf, { maxBytes = MAX_ARTIFACT_BYTES } = {}) {
  const files = new Map();
  // (zipFiles stops at 1 GB for each archive it reads: an aar of a few MB with many jars in it would be that many GB in this process)
  let room = maxBytes;
  const add = (name, body) => {
    room -= body.length;
    if (room < 0) throw new Error(`Not a plain zip archive: more than ${Math.round(maxBytes / 2 ** 20)} MB unpacked, the jars inside it included`);
    files.set(name, body);
  };
  for (const [name, body] of zipFiles(buf, { jar: true })) {
    if (/^(classes\.jar|lint\.jar|libs\/[^/]+\.jar)$/.test(name)) {
      let inner;
      try { inner = zipFiles(body, { jar: true }); } catch { add(name, body); continue; }
      for (const [n, b] of inner) add(`${name}!/${n}`, b);
    } else add(name, body);
  }
  return files;
}

// What a tool writes into a manifest about the build and not about the code: the JDK, the tool, who and when.
// Every other attribute (Main-Class, Automatic-Module-Name, Class-Path, Multi-Release, versions...) is compared.
export const BUILD_ATTRIBUTES = ['created-by', 'built-by', 'build-jdk', 'build-jdk-spec', 'build-os', 'build-host', 'build-date', 'build-time', 'build-timestamp', 'bnd-lastmodified', 'tool', 'originally-created-by'];
/** A manifest's sections as [[name → value]] (continuation lines joined, names in lower case), or null when it is no manifest. */
export function manifestSections(buf) {
  const text = buf.toString('utf8').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const sections = [];
  for (const block of text.split(/\n{2,}/)) {
    if (block === '') continue;
    const attrs = new Map();
    let last = null;
    for (const line of block.split('\n')) {
      if (line.startsWith(' ')) { // more of the value before it: Java's reader takes a continuation nowhere else
        if (last === null) return null;
        attrs.set(last, attrs.get(last) + line.slice(1));
        continue;
      }
      const m = /^([A-Za-z0-9][\w-]{0,69}): (.*)$/.exec(line); // (Java's reader asks for the space too)
      if (!m || attrs.has(m[1].toLowerCase())) return null;
      attrs.set(last = m[1].toLowerCase(), m[2]);
    }
    sections.push(attrs);
  }
  return sections;
}
const MANIFEST = /(^|!\/)META-INF\/MANIFEST\.MF$/;
const MAVEN_RECORD = /(^|!\/)META-INF\/maven\/[^/]+\/[^/]+\/pom\.(xml|properties)$/;
/** Whether two manifests say the same once the attributes about the build (or those of `leftOut`) are left out. */
export function sameManifest(a, b, leftOut = BUILD_ATTRIBUTES) {
  const [x, y] = [a ? manifestSections(a) : [], b ? manifestSections(b) : []];
  if (!x || !y) return false;
  // (every section after the first is about one entry, which it names: Java reads no manifest without that)
  if ([x, y].some(s => s.slice(1).some(m => !m.has('name')))) return false;
  const code = (s) => s.map(m => [...m].filter(([k]) => !leftOut.includes(k)).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0)));
  return JSON.stringify(code(x)) === JSON.stringify(code(y));
}

// What jarsigner adds to a jar: a list of hashes (.SF) and the signature over it, both named after the key.
const SIGNATURE_FILE = /^META-INF\/([A-Z0-9_-]{1,8})\.(SF|RSA|DSA|EC)$/;
const DIGESTS = { 'sha1-digest': 'sha1', 'sha-1-digest': 'sha1', 'sha-256-digest': 'sha256', 'sha-384-digest': 'sha384', 'sha-512-digest': 'sha512' };
/**
 * A signed jar without its signature: { files: the signature files, rest: Map path → content of the others, the
 * manifest without the hashes of the files }. Null when the jar is not signed, or not every hash holds: each file but
 * the manifest and the signature files has to have one, each of a kind we know and right, and none may be of a file that
 * is not there. Only then do the hashes say nothing that the files do not. Who signed, and whether the signature is valid,
 * is not looked at: the files are compared with the build's either way.
 */
export function withoutSignature(files) {
  const signature = [...files.keys()].filter(f => SIGNATURE_FILE.test(f));
  const keys = (sf) => [...new Set(signature.filter(f => f.endsWith('.SF') === sf).map(f => SIGNATURE_FILE.exec(f)[1]))].sort().join(' ');
  const sections = files.has('META-INF/MANIFEST.MF') ? manifestSections(files.get('META-INF/MANIFEST.MF')) : null;
  if (!signature.length || keys(true) !== keys(false) || !sections?.length) return null;
  const hashed = new Set(), plain = [sections[0]];
  for (const section of sections.slice(1)) {
    const name = section.get('name'), digests = [...section.keys()].filter(k => k.endsWith('-digest'));
    if (!digests.length) { plain.push(section); continue; }
    const body = files.get(name);
    if (!body || hashed.has(name) || digests.some(k => !Object.hasOwn(DIGESTS, k) || createHash(DIGESTS[k]).update(body).digest('base64') !== section.get(k))) return null;
    hashed.add(name);
    const more = new Map([...section].filter(([k]) => !digests.includes(k)));
    if (more.size > 1) plain.push(more);
  }
  const rest = new Map([...files].filter(([f]) => !signature.includes(f)));
  if ([...rest.keys()].some(f => f !== 'META-INF/MANIFEST.MF' && !hashed.has(f))) return null;
  rest.set('META-INF/MANIFEST.MF', Buffer.from(plain.map(s => [...s].map(([k, v]) => `${k}: ${v}\n`).join('')).join('\n')));
  return { files: signature, rest };
}

/**
 * Compare the published artifact's files with a rebuilt one's. `metadata`: files that differ, or are on one side
 * only, and are the build's record of itself, not code or resources the app gets to read as such: a manifest that
 * says the same once the attributes about the build are left out, and Maven's copy of the POM and its properties
 * (META-INF/maven/<group>/<artifact>/pom.xml and pom.properties, nothing else there). Class files and every other file have to be identical, but for `lineEndings` in text files.
 * `signature`: the published jar's signature files, when it is signed and ours is not and the signature can be set aside (withoutSignature).
 */
export function compareArtifacts(want, got, wantBuf, gotBuf) {
  const files = want.size;
  const signed = [...got.keys()].some(f => SIGNATURE_FILE.test(f)) ? null : withoutSignature(want);
  if (signed) {
    want = signed.rest;
    // (nothing but the hashes differed: no build metadata to speak of)
    const ours = got.get('META-INF/MANIFEST.MF');
    if (ours && sameManifest(want.get('META-INF/MANIFEST.MF'), ours, [])) want.set('META-INF/MANIFEST.MF', ours);
  }
  const all = [...new Set([...want.keys(), ...got.keys()])].sort();
  const metadata = all.filter(f => (MAVEN_RECORD.test(f) && !(want.get(f) && got.get(f) && want.get(f).equals(got.get(f))))
    || (MANIFEST.test(f) && !(want.get(f) && got.get(f) && want.get(f).equals(got.get(f))) && sameManifest(want.get(f), got.get(f))));
  const both = all.filter(f => want.has(f) && got.has(f) && !got.get(f).equals(want.get(f)) && !metadata.includes(f));
  const lf = (b) => b.toString('latin1').replace(/\r\n/g, '\n');
  const lineEndings = both.filter(f => !f.endsWith('.class') && !want.get(f).includes(0) && !got.get(f).includes(0) && lf(want.get(f)) === lf(got.get(f))); // (text files: no NUL byte)
  return {
    identical: sha256(wantBuf) === sha256(gotBuf),
    files,
    missing: all.filter(f => want.has(f) && !got.has(f) && !metadata.includes(f)),
    extra: all.filter(f => !want.has(f) && got.has(f) && !metadata.includes(f)),
    changed: both.filter(f => !lineEndings.includes(f)),
    lineEndings,
    metadata,
    signature: signed?.files ?? [],
  };
}
const differing = (c) => c.changed.length + c.missing.length + c.extra.length;

/** The note of a comparison that counts as reproduced, else null. */
export function gradleReproducedNote(cmp, ext) {
  if (differing(cmp)) return null;
  if (cmp.identical) return `Byte-identical ${ext}`;
  const apart = [];
  if (cmp.signature.length) apart.push('the signature');
  if (cmp.metadata.length) apart.push(`build metadata (${cmp.metadata.some(f => MANIFEST.test(f)) ? 'manifest attributes about the build' : ''}${cmp.metadata.some(f => MANIFEST.test(f)) && cmp.metadata.some(f => MAVEN_RECORD.test(f)) ? ', ' : ''}${cmp.metadata.some(f => MAVEN_RECORD.test(f)) ? 'META-INF/maven' : ''})`);
  if (cmp.lineEndings.length) apart.push(`line endings in ${cmp.lineEndings.length} ${cmp.lineEndings.length === 1 ? 'file' : 'files'}`);
  return `All ${cmp.files} files of the ${ext} identical${apart.length ? ` apart from ${apart.join(' and ')}` : ''}`;
}

/** What the published file says of the JDK that built it: { jdk, why } (jdk 0: nothing), and whether Maven made it. */
export function publishedHints(files) {
  const manifest = [...files].find(([f]) => f === 'META-INF/MANIFEST.MF' || f === 'classes.jar!/META-INF/MANIFEST.MF')?.[1];
  const main = manifest ? manifestSections(manifest)?.[0] : null;
  const madeBy = /maven/i.test(main?.get('created-by') || '') || [...files.keys()].some(f => MAVEN_RECORD.test(f) && f.endsWith('/pom.properties')) && !/gradle/i.test(main?.get('created-by') || '') ? 'maven' : '';
  const said = main?.get('build-jdk-spec') || main?.get('build-jdk') || /^(?:1\.)?\d+[.\d_]* \(/.exec(main?.get('created-by') || '')?.[0];
  const n = said ? Number(/^(?:1\.)?(\d+)/.exec(said)?.[1]) : 0;
  if (n >= 6 && n <= 40) return { jdk: n, why: 'the manifest', madeBy };
  // else the newest class file format in it, as the lowest JDK that writes it (outside META-INF/versions: newer on purpose)
  let major = 0;
  for (const [f, b] of files) {
    if (f.endsWith('.class') && !/META-INF\/versions\//.test(f) && b.length >= 8 && b.readUInt32BE(0) === 0xcafebabe) major = Math.max(major, b.readUInt16BE(6));
  }
  return { jdk: 0, why: '', madeBy, classes: major >= 50 ? major - 44 : 0 };
}

/** The JDK of the image that is the same as `n` or the next newer one. */
export const fitJdk = (n) => JDKS.find(j => j >= n) ?? JDKS[JDKS.length - 1];

/**
 * What a failed build says of the JDK: the one it asks for, or, when the JDK was too new for the Gradle that
 * runs, the next older one. null when it says nothing of that.
 */
export function jdkAskedFor(log, current) {
  const text = String(log);
  const asked = /(?:requires Java|compatible with Java|requires at least JVM runtime version|needs Java|Java version) (\d{1,2})\b/.exec(text)?.[1];
  if (asked && Number(asked) > current) return fitJdk(Number(asked));
  if (/Unsupported class file major version \d+|Could not determine java version from|Unsupported Java\. *\n?.*Your build is currently configured to use Java/.test(text)) {
    const older = JDKS.filter(j => j < current).pop();
    return older ?? null;
  }
  return null;
}

/** The line of a Gradle or Maven log that says why it failed. */
export function gradleFailureLine(log) {
  const lines = String(log).split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('== proxy') && !l.startsWith('Picked up JAVA_TOOL_OPTIONS'));
  const what = lines.findIndex(l => l === '* What went wrong:');
  if (what >= 0 && lines[what + 1]) return `${lines[what + 1]}${lines[what + 2] && !lines[what + 2].startsWith('*') ? ` ${lines[what + 2]}` : ''}`;
  return lines.findLast(l => /^\[ERROR\] (?!\s*$)(?!-> \[Help)(?!Re-run)(?!To see)(?!For more)(?!\[Help)/.test(l)) || failureLine(lines.join('\n'));
}

/** The tag of a version among a repository's tags: as for PyPI, with the artifact's name and the repository's. */
export function gradleTag(tags, name, version, repoUrl = '') {
  const artifact = name.split(':')[1];
  const repo = String(repoUrl).replace(/\.git$/, '').split('/').pop() || '';
  return pipTag(tags, artifact, version) || (repo && repo !== artifact ? pipTag(tags, repo, version) : null);
}

/**
 * Repository of a Maven artifact (the POM's, cached in db.sources; for a JitPack one, com.github.<user>:<repo> or
 * com.github.<user>.<repo>:<module>, the repository it names) and the tag of this version. A JitPack version can
 * be a commit: then that commit.
 */
export async function gradleSourceOf(db, name, version, { resolve = resolveRepo, lsRemote = lsRemoteTags, cacheDir = MAVEN_CACHE_DIR } = {}) {
  let src = db.prepare(`SELECT repo_url FROM sources WHERE ecosystem = 'gradle' AND name = ?`).get(name);
  if (!src) {
    // (JitPack names one module of a repository that builds several com.github.<user>.<repo>:<module>; a GitHub user name has no dot)
    const jitpack = /^com\.github\.([A-Za-z0-9][A-Za-z0-9-]{0,38})(?:\.([A-Za-z0-9][\w.-]{0,99}))?:([A-Za-z0-9][\w.-]{0,99})$/.exec(name);
    // (a lookup that fails throws, as for PyPI: only a POM that names no repository is stored as none; the POM is
    // Maven Central's first, which is not asked while it is left alone after a 429, and whose 429 here starts that)
    const blocked = centralBlockedUntil(cacheDir);
    if (blocked) throw blockedError(blocked);
    let r = await resolve({ ecosystem: 'gradle', name, version: version.split('@')[0] }).catch((e) => { const c = centralRefusal(e, cacheDir); if (c === e && jitpack) return {}; throw c; });
    if (!r.url && jitpack) r = { url: `https://github.com/${jitpack[1]}/${jitpack[2] || jitpack[3]}` };
    db.prepare(`INSERT OR REPLACE INTO sources (ecosystem, name, repo_url) VALUES ('gradle', ?, ?)`).run(name, r.url || null);
    src = { repo_url: r.url || null };
  }
  if (!src.repo_url) return null;
  const v = version.split('@')[0];
  return {
    repoUrl: src.repo_url,
    tagOf: async () => {
      let unlisted = null;
      const tags = await lsRemote(src.repo_url).catch((e) => { unlisted = e.message || 'git ls-remote failed'; return null; });
      const tag = tags ? gradleTag(tags, name, v, src.repo_url) : null;
      const plain = tag && /^[A-Za-z0-9][\w.@/+-]{0,200}$/.test(tag) && !tag.includes('..') ? tag : null;
      if (!plain && /^[0-9a-f]{7,40}$/.test(v) && /[a-f]/.test(v) && /^com\.github\./.test(name)) return { ref: v, commit: v.length === 40 ? v : null, unlisted: null };
      return { ref: plain, commit: plain && isCommit(tags.get(plain)) ? tags.get(plain) : null, unlisted };
    },
  };
}

/**
 * Whether the build downloaded the very file it was to make (its Gradle cache or Maven's local repository has
 * it from a remote repository): then what it left proves nothing. This catches a build that fetches it as a
 * dependency (a sample app that uses the released version), not one written to fetch it: the build step can
 * reach the Maven repositories (README, "Maven and Gradle").
 */
export function downloadedItself(workDir, name, version, ext) {
  const [group, artifact] = name.split(':');
  const file = `${artifact}-${version}.${ext}`;
  const gradle = path.join(workDir, 'dr', 'gradle-home', 'caches', 'modules-2', 'files-2.1', group, artifact, version);
  try {
    for (const hash of fs.readdirSync(gradle)) if (fs.existsSync(path.join(gradle, hash, file))) return true;
  } catch { /* not downloaded */ }
  const record = path.join(workDir, 'dr', 'm2', ...group.split('.'), artifact, version, '_remote.repositories');
  try {
    const st = fs.lstatSync(record);
    if (st.isFile() && st.size < 65536 && new RegExp(`^${file.replace(/[.+]/g, '\\$&')}>[^=\\s]+=`, 'm').test(fs.readFileSync(record, 'latin1'))) return true;
  } catch { /* none */ }
  return false;
}

const blockFile = (cacheDir) => path.join(cacheDir, 'central-blocked.json');
/** Until when (ms) Maven Central is left alone after it answered "too many requests", 0 when it is not. */
export function centralBlockedUntil(cacheDir = MAVEN_CACHE_DIR, now = Date.now()) {
  try { const until = Number(JSON.parse(fs.readFileSync(blockFile(cacheDir), 'utf8')).until); return until > now ? until : 0; } catch { return 0; }
}
/**
 * Maven Central answered 429: no Gradle or Maven build for an hour, and twice as long each time it does so again
 * within two days, up to a day. (Its blocks grow when the downloads go on, and asking harder makes them longer.)
 * A 429 while the wait is already on (a build that was running when another one noted it) changes nothing.
 */
export function noteCentralBlock(cacheDir = MAVEN_CACHE_DIR, now = Date.now()) {
  let hours = 1;
  try {
    const b = JSON.parse(fs.readFileSync(blockFile(cacheDir), 'utf8'));
    if (Number(b.until) > now) return Number(b.until);
    if (now - Number(b.at) < 48 * HOUR && Number(b.hours) >= 1) hours = Math.min(24, Number(b.hours) * 2);
  } catch { /* the first */ }
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(blockFile(cacheDir), JSON.stringify({ at: now, hours, until: now + hours * HOUR }));
  return now + hours * HOUR;
}
const blockedError = (until) => new Error(`Maven Central answered "too many requests" (HTTP 429): Gradle and Maven builds wait until ${new Date(until).toISOString()}`);
/** The error of a lookup at Maven Central: when it is a 429, the block is noted and the error says until when; any other as it is. */
const centralRefusal = (e, cacheDir) => (/^https:\/\/repo1\.maven\.org\/\S*: HTTP 429$/.test(e?.message || '') ? blockedError(noteCentralBlock(cacheDir)) : e);

/**
 * Keeps the cache of Maven Central's files under `maxBytes`: the files not read for the longest go first, down to
 * nine tenths. Also what a stopped proxy left half written, and "not found" notes past their day. Returns { bytes, removed }.
 */
export function pruneMavenCache(cacheDir = MAVEN_CACHE_DIR, maxBytes = MAVEN_CACHE_BYTES, now = Date.now()) {
  const files = [];
  let bytes = 0, removed = 0;
  const drop = (f) => { try { fs.rmSync(f.path, { force: true }); bytes -= f.size; removed++; } catch { /* next time */ } };
  for (const host of CACHED_HOSTS) {
    let dirs = [];
    try { dirs = fs.readdirSync(path.join(cacheDir, host)); } catch { continue; }
    for (const d of dirs) {
      let names = [];
      try { names = fs.readdirSync(path.join(cacheDir, host, d)); } catch { continue; }
      for (const n of names) {
        const p = path.join(cacheDir, host, d, n);
        let st;
        try { st = fs.lstatSync(p); } catch { continue; }
        if (!st.isFile()) continue;
        const f = { path: p, size: st.size, read: st.atimeMs };
        bytes += st.size;
        if ((n.endsWith('.tmp') && now - st.mtimeMs > HOUR) || (n.endsWith('.404') && now - st.mtimeMs > 24 * HOUR)) drop(f);
        else files.push(f);
      }
    }
  }
  if (bytes > maxBytes) {
    files.sort((a, b) => a.read - b.read);
    for (const f of files) { if (bytes <= maxBytes * 0.9) break; drop(f); }
  }
  return { bytes, removed };
}

/**
 * The build's network: internal, without DNS, on a subnet of its own (tried until one is free), so that the proxy
 * has an address known before it starts. Returns { subnet, proxy } (the proxy's address).
 */
export function makeNetwork(cli, name) {
  spawnSync(cli, ['network', 'rm', '-f', name], { stdio: 'ignore' });
  for (let i = 0; i < 8; i++) {
    const n = 1 + Math.floor(Math.random() * 250);
    const subnet = `10.231.${n}.0/24`;
    const args = ['network', 'create', '--internal', ...(cli === 'docker' ? [] : ['--disable-dns']), '--subnet', subnet, name];
    if (spawnSync(cli, args, { stdio: 'ignore' }).status === 0) return { subnet, proxy: `10.231.${n}.2` };
  }
  throw new Error(`${cli} network create --internal ${name} failed`);
}

/**
 * The proxy: a container on the build's internal network, at `ip`, and on the default one. It alone has the cache
 * of Maven Central's files (`cacheDir`), and no code of a repository runs in it. Returns { stop(), certificate,
 * cacheSaid() }: the certificate the build has to trust for the hosts the proxy answers itself (null: none), and
 * how many requests the cache and Maven Central answered so far. Throws when it does not start.
 */
async function startProxy({ cli, net, ip, name, workDir, logFile, cacheDir }) {
  const proxyDir = path.join(workDir, '..', 'proxy');
  fs.mkdirSync(proxyDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  for (const f of ['ready.json', 'cache.json']) fs.rmSync(path.join(proxyDir, f), { force: true });
  const args = sandboxArgs({ image: CLONE_IMAGE, name, workDir: proxyDir, env: { ALLOWED_HOSTS: ALLOWED_HOSTS.join(','), CACHED_HOSTS: CACHED_HOSTS.join(','), GONE_HOSTS: GONE_HOSTS.join(','), CACHE_DIR: '/cache', STATE_DIR: '/work' }, network: net, cli, limits: { ...LIMITS, memory: '256m', cpus: '1', pids: '64' }, script: 'exec node -e "$PROXY"' });
  // (the script goes in by name: the proxy's code as an environment variable, so bash -c gets no quotes to parse)
  args.splice(args.indexOf(CLONE_IMAGE), 0, '-e', `PROXY=${PROXY_SCRIPT}`, '--ip', ip, '-v', `${path.resolve(cacheDir)}:/cache:rw`);
  const out = fs.openSync(logFile, 'a');
  const child = spawn(cli, args, { stdio: ['ignore', out, out] });
  fs.closeSync(out);
  // and out to the world: the default network as well
  for (let i = 0; i < 50; i++) {
    if (spawnSync(cli, ['network', 'connect', cli === 'docker' ? 'bridge' : 'podman', name], { stdio: 'ignore' }).status === 0) break;
    await new Promise(r => setTimeout(r, 200));
  }
  const stop = () => { spawnSync(cli, ['rm', '-f', '-t', '0', name], { stdio: 'ignore' }); child.kill('SIGKILL'); };
  const state = (file) => { try { const st = fs.lstatSync(path.join(proxyDir, file)); return st.isFile() && st.size < 65536 ? JSON.parse(fs.readFileSync(path.join(proxyDir, file), 'utf8')) : null; } catch { return null; } };
  // It says when it listens (ready.json), and with which certificate.
  let ready = null;
  for (let i = 0; i < 300 && !(ready = state('ready.json')); i++) await new Promise(r => setTimeout(r, 100));
  if (!ready) { stop(); throw new Error('the proxy of the build did not start'); }
  const certificate = typeof ready.certificate === 'string' && /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]{100,4000}-----END CERTIFICATE-----\n?$/.test(ready.certificate) ? ready.certificate : null;
  return { stop, certificate, cacheSaid: () => state('cache.json') };
}

/**
 * Never throws for a failed build, only for a repository the host cannot reach. The row's `phase` says where a
 * failure happened: source, clone, tools (the steps that need the network, which the service tries a second
 * time later), build or compare. `unsupported`: no Maven repository we read has the version as a jar or aar.
 */
export async function rebuildGradle({ name, version, source, workRoot, recipe = null, fetchImpl = fetch, cli = CONTAINER_CLI, limits = GRADLE_LIMITS, cacheDir = MAVEN_CACHE_DIR }) {
  const skip = (note) => ({ ecosystem: 'gradle', name, version, result: 'unsupported', note, phase: 'source', seconds: 0, ...(recipe ? { recipe: recipe.key, recipeEvent: recipe.event || null } : {}) });
  if (!isGradleName(name) || !isGradleVersion(version)) return skip('Not a Maven name and version');
  // (thrown, here and below, so no result is kept: a build Maven Central refused to serve says nothing about the artifact)
  const blocked = centralBlockedUntil(cacheDir);
  if (blocked) throw blockedError(blocked);
  const where = await findArtifact(name, version, fetchImpl).catch((e) => { throw centralRefusal(e, cacheDir); });
  if (where.none) return skip(where.none);
  // (thrown, so no result is kept: the version is tried again once the image is there)
  if (!gradleImageExists(cli)) throw new Error(`the image ${GRADLE_IMAGE} is not built on this host (README, "Maven and Gradle")`);
  const slug = `gradle+${name.replace(':', '+')}@${version}`.replace(/[^a-zA-Z0-9.@+-]/g, '_');
  const dir = path.join(workRoot, slug);
  removeTree(dir);
  try {
    return await rebuildIn(dir, { name, version, source, where, slug, recipe, fetchImpl, cli, limits, cacheDir });
  } catch (e) {
    removeTree(dir);
    throw e;
  }
}

async function rebuildIn(dir, { name, version, source, where, slug, recipe, fetchImpl, cli, limits, cacheDir }) {
  const { ext, url } = where;
  const v = version.split('@')[0];
  const workDir = path.join(dir, 'work'), outDir = path.join(dir, 'out');
  fs.mkdirSync(workDir, { recursive: true }); fs.mkdirSync(outDir, { recursive: true });
  const logFile = path.join(dir, 'build.log');
  const t0 = Date.now();

  const r = await fetchImpl(url, { signal: AbortSignal.timeout(300000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const registryBuf = Buffer.from(await r.arrayBuffer());
  if (where.sha1 && createHash('sha1').update(registryBuf).digest('hex') !== where.sha1) throw new Error(`${name}@${version}: the downloaded file does not have the repository's checksum`);
  const x = sha256(registryBuf);
  const row = { ecosystem: 'gradle', name, version, sha256: x, artifact: path.basename(url), commit: null, ref: null, repoUrl: source?.repoUrl || null, toolchain: null,
    sandbox: recipe ? RECIPE_SANDBOX : 'clone+tools: network, no code of the repository runs; build: only Maven repositories, through a proxy', log: logFile,
    ...(recipe ? { recipe: recipe.key, recipeEvent: recipe.event || null } : {}) };
  const done = (result, note, phase = null) => {
    removeTree(workDir);
    removeTree(path.join(dir, 'proxy'));
    return { ...row, result, note, phase, seconds: Math.round((Date.now() - t0) / 1000) };
  };

  let published;
  try { published = artifactFiles(registryBuf); } catch (e) { return done('failed', `The repository's file could not be read: ${String(e.message).slice(0, 120)}`, 'compare'); }
  if (!source?.repoUrl) return done('failed', 'No source repository found for this package');
  const tag = await source.tagOf();
  if (!tag.ref) {
    return tag.unlisted
      ? done('failed', `The source repository could not be read: ${tag.unlisted.slice(0, 160)}`, 'source')
      : done('failed', 'The repository has no tag for this version');
  }
  row.ref = tag.ref; row.commit = tag.commit;
  const hints = publishedHints(published);
  fs.writeFileSync(logFile, `== ${name}@${version} ${url} sha256 ${x}\n== image ${GRADLE_IMAGE}\n${recipe ? `== recipe ${recipe.key} ${recipe.repo} ${tag.ref}\n` : ''}`);
  const cname = `dr-${process.pid}-${slug.replace(/[^a-zA-Z0-9.-]/g, '_')}`.slice(0, 90);
  const net = { name: `${cname}-net`, made: null };
  const HOW = { clone: 'network, git only', tools: 'network, no code of the repository runs', build: 'only Maven repositories, through the proxy' };
  const env = { REPO: source.repoUrl, REF: tag.ref, NAME: name, HINT_JDK: String(hints.jdk || 0), HINT_WHY: hints.why, MADE_BY: hints.madeBy, AT: recipe?.dir || '' };
  // Each run of a phase logs to a file of its own, read whole (head and tail when it is long) and then added to
  // build.log: what is read of a run is that run's, however long the runs before it were.
  const said_ = {};
  let runs = 0;
  const runIn = async (phase, more = {}, extra = []) => {
    const name2 = `${cname}-${phase}`;
    const out = phase === 'build' ? outDir : null;
    const own = path.join(dir, `phase-${++runs}.log`);
    const args = sandboxArgs({ image: phase === 'clone' ? CLONE_IMAGE : GRADLE_IMAGE, name: name2, workDir, outDir: out, env: { ...env, ...more, PHASE: phase }, network: phase === 'build' ? net.name : 'default', cli, limits, script: GRADLE_SCRIPT });
    args.splice(args.indexOf(phase === 'clone' ? CLONE_IMAGE : GRADLE_IMAGE), 0, ...extra);
    const result = await runPhase({ cli, name: name2, logFile: own, workDir, outDir: out, limits, args });
    said_[phase] = `\n=== phase ${phase} (${HOW[phase]})\n${boundedLog(own)}`;
    fs.appendFileSync(logFile, said_[phase]);
    fs.rmSync(own, { force: true });
    return result;
  };
  const logOf = (phase) => said_[phase] || '';
  const stopped = (run, phase) => run.timedOut ? done('failed', `The ${phase} step did not finish in ${limits.phaseMs / 60000} minutes`, phase)
    : run.tooBig ? done('failed', `The ${phase} step used more than ${Math.round(limits.diskBytes / 2 ** 30)} GB of disk`, phase) : null;

  let run = await runIn('clone');
  if (stopped(run, 'clone')) return stopped(run, 'clone');
  if (run.code !== 0) return done('failed', `clone failed: ${failureLine(logOf('clone')).slice(0, 160)}`, 'clone');
  // What the clone step says (gradle-sandbox.sh, gradle-prepare.py): whole lines, the last of each kind.
  const said = (re) => logOf('clone').split('\n').map(l => re.exec(l)?.[1]).filter(Boolean).pop();
  // (the commit is the first such line: git log prints it before gradle-prepare.py, whose lines carry names from the checkout)
  const cloned = logOf('clone').split('\n').map(l => /^commit ([0-9a-f]{40})(?: |$)/.exec(l)?.[1]).find(Boolean);
  if (cloned) row.commit = cloned;
  const tool = said(/^== tool (gradle|maven|none)$/);
  if (recipe && tool !== 'gradle') return done('failed', `The repository has no Gradle build ${recipe.dir ? `in ${recipe.dir}` : 'at its top'}`, 'clone');
  if (tool !== 'gradle' && tool !== 'maven') return done('failed', 'The repository has neither a Gradle wrapper nor a pom.xml at its top', 'clone');
  const at = said(/^== project directory: (.+)$/);
  if (!at || !plainPath(at)) return done('failed', 'The clone step did not say where the build starts', 'clone');
  let jdk = fitJdk(Number(said(/^== jdk (\d{1,2}) /)) || 11);
  if (hints.classes && fitJdk(hints.classes) > jdk) jdk = fitJdk(hints.classes); // nothing older than what writes its class files
  const jdkWhy = (said(/^== jdk \d{1,2} \((.{1,80})\)$/) || '').replace(/[^\x20-\x7e]|;/g, '?');
  const gradle = said(/^== gradle (\d+(?:\.\d+){1,2}(?:-rc-\d+)?)$/);
  const gradleSum = said(/^== gradle sha256 ([0-9a-f]{64})$/) || '';
  const alsoJdks = [...new Set(logOf('clone').split('\n').map(l => /^== jdk also (\d{1,2})$/.exec(l)?.[1]).filter(Boolean).map(n => fitJdk(Number(n))))];
  const dummy = logOf('clone').split('\n').filter(l => /^== env [A-Z][A-Z0-9_]{0,90}$/.test(l)).map(l => l.slice(7));

  if (tool === 'gradle') {
    if (!gradle) return done('failed', 'The Gradle wrapper names no official Gradle distribution', 'clone');
    run = await runIn('tools', { GRADLE: gradle, GRADLE_SHA256: gradleSum });
    if (stopped(run, 'tools')) return stopped(run, 'tools');
    if (run.code !== 0) return done('failed', `tools failed: ${failureLine(logOf('tools')).slice(0, 160)}`, 'tools');
  }

  // The build's own network: internal, so the proxy is the only host on it that leads anywhere, and without DNS
  // (podman's resolver answers names of the world on an internal network too: a way out by DNS queries). The
  // build finds the proxy by an /etc/hosts line.
  pruneMavenCache(cacheDir);
  net.made = makeNetwork(cli, net.name);
  const proxyLog = path.join(dir, 'proxy.log');
  const proxy = await startProxy({ cli, net: net.name, ip: net.made.proxy, name: `${cname}-proxy`, workDir, logFile: proxyLog, cacheDir })
    .catch((e) => { spawnSync(cli, ['network', 'rm', '-f', net.name], { stdio: 'ignore' }); throw e; });
  try {
    // Tries: the JDK named, then the one a failed build asks for; publishToMavenLocal, else what the build has instead.
    const tried = [], triedJdks = new Set();
    let task = tool === 'gradle' ? 'publishToMavenLocal' : '', best = null, bestTry = null, unreadable = null, lastFailure = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      triedJdks.add(jdk);
      tried.push(`${tool === 'gradle' ? `Gradle ${gradle}` : 'Maven'}, JDK ${jdk}${task && task !== 'publishToMavenLocal' ? `, ${task}` : ''}`);
      // (a recipe: its commands instead of the task, once; what they are told is the artifact and the tag)
      const told = recipe ? { RECIPE_BUILD: recipe.build.join('\n'), VERSION: v } : {};
      run = await runIn('build', { TOOL: tool, DIR: at === '.' ? '' : at, JDK: String(jdk), TASK: recipe ? '' : task, PROXY: 'proxy:3128', PROXY_CERT: proxy.certificate || '', DUMMY_ENV: dummy.join(' '), ...told }, ['--add-host', `proxy:${net.made.proxy}`, ...(cli === 'docker' ? [] : ['--dns', 'none'])]);
      // Maven Central refused a download (the proxy says so): it is left alone for a while, and unless the artifact
      // came out reproduced all the same, this build says nothing about it. No further try either.
      const refused429 = fs.existsSync(proxyLog) && /^== proxy cache: \S+ answered 429 /m.test(boundedLog(proxyLog));
      if (refused429 && (run.timedOut || run.tooBig)) throw blockedError(noteCentralBlock(cacheDir));
      if (stopped(run, 'build')) return stopped(run, 'build');
      const log = logOf('build');
      if (recipe) {
        // The Java the recipe's last gradle call ran on (the commands may choose another JDK of the image): gradle-sandbox.sh
        // says it once more after the build, where a long log is not cut and nothing the build prints can follow.
        const ran = /^== recipe java \S+ version "(?:1\.)?(\d{1,2})[."]/m.exec(log.slice(log.lastIndexOf('\n== build exit ') + 1))?.[1];
        tried[tried.length - 1] = `Gradle ${gradle}, JDK ${ran || jdk}`;
      }
      const exit = Number([...log.matchAll(/^== build exit (\d+)$/gm)].pop()?.[1] ?? run.code); // (the script's line is the last: the build's own output comes before it)
      if (downloadedItself(workDir, name, v, ext)) return done('failed', `The build downloaded ${name}:${v} itself from a Maven repository: what it made proves nothing`, 'build');
      // (a recipe's build that failed made nothing to judge: what it left before it stopped is no statement about the artifact)
      for (const c of recipe && exit !== 0 ? [] : readOutputs(outDir)) {
        if (c.unreadable) { unreadable ??= c.unreadable; continue; }
        let cmp;
        try { cmp = compareArtifacts(published, artifactFiles(c.buf), registryBuf, c.buf); } catch (e) { unreadable ??= `The rebuilt file could not be read: ${String(e.message).slice(0, 120)}`; continue; }
        // (only a file with at least half of the published one's files counts as an attempt at it: any two jars share a
        // manifest, and a build of another module of the repository is no rebuild of this one that "differs")
        if (cmp.missing.length * 2 > cmp.files || (cmp.files === 0 && cmp.extra.length)) continue;
        if (!best || differing(cmp) < differing(best) || (differing(cmp) === differing(best) && cmp.identical && !best.identical)) { best = cmp; bestTry = { path: c.path, attempt }; }
      }
      if (best) fs.appendFileSync(logFile, `== closest so far: ${bestTry.path} ${JSON.stringify({ ...best, missing: best.missing.slice(0, 50), extra: best.extra.slice(0, 50), changed: best.changed.slice(0, 50), lineEndings: best.lineEndings.slice(0, 50) }).slice(0, 20000)}\n`);
      if (refused429) {
        const until = noteCentralBlock(cacheDir);
        if (!(best && gradleReproducedNote(best, ext))) throw blockedError(until);
      }
      if (best && gradleReproducedNote(best, ext)) break;
      if (exit !== 0 && !(task === 'assemble' && lastFailure)) lastFailure = gradleFailureLine(log.replace(/^=== phase .*$/m, ''));
      if (recipe) break; // the publisher's build as the recipe writes it down: no other JDK, no other task
      const asked = exit !== 0 ? jdkAskedFor(log, jdk) : null;
      if (asked && !triedJdks.has(asked)) { jdk = asked; continue; }
      // Classes that came out different: javac and kotlinc write other bytecode on another JDK. The next JDK the clone step named.
      const other = best && best.changed.some(f => f.endsWith('.class')) ? alsoJdks.find(j => !triedJdks.has(j)) : null;
      if (other) { jdk = other; continue; }
      if (tool === 'gradle' && /Task '?publishToMavenLocal'? not found/.test(log) && task !== 'install') { task = 'install'; continue; }
      if (tool === 'gradle' && !best && task !== 'assemble') { task = 'assemble'; continue; } // what a project builds when its publications cannot be made here (signing, other platforms)
      break;
    }
    row.toolchain = `${tried[bestTry && gradleReproducedNote(best, ext) ? bestTry.attempt : tried.length - 1]}${recipe ? '' : jdkWhy ? ` (JDK: ${jdkWhy})` : ''}`;
    const proxySaid = fs.existsSync(proxyLog) ? boundedLog(proxyLog) : '';
    const cache = proxy.cacheSaid();
    fs.appendFileSync(logFile, `\n=== proxy\n${proxySaid}${cache ? `== proxy cache: ${Number(cache.cache) || 0} requests answered from the cache, ${Number(cache.central) || 0} by Maven Central\n` : ''}`);
    const refused = [...new Set([...proxySaid.matchAll(/^== proxy refused (\S{1,100})$/gm)].map(m => m[1]))];
    const over = /^== proxy cache: over the limit of (\d{1,9}) requests /m.exec(proxySaid)?.[1];
    const blocked = `${refused.length ? `; the proxy refused ${refused.slice(0, 3).join(', ')}${refused.length > 3 ? ` and ${refused.length - 3} more` : ''}` : ''}${over ? `; the build asked Maven Central more than ${over} times, the rest was refused` : ''}`;
    if (!best) {
      if (unreadable) return done('failed', unreadable, 'compare');
      return done('failed', `build failed: ${(lastFailure || 'it made no jar or aar with the files of this one').slice(0, 200)}${blocked}`.slice(0, 400), 'build');
    }
    const ok = gradleReproducedNote(best, ext);
    if (ok) return done('reproduced', ok);
    return done('failed', `Rebuilt tarball differs: ${pipDiffNote(best)}${blocked}`.slice(0, 400), 'compare');
  } finally {
    proxy.stop();
    spawnSync(cli, ['network', 'rm', '-f', net.name], { stdio: 'ignore' });
  }
}

/** What the build step left in /out: its list, read as data, and each file it names, a regular file up to the size limit, one at a time. */
function* readOutputs(outDir) {
  let list = '';
  try { const st = fs.lstatSync(path.join(outDir, 'list.txt')); if (st.isFile() && st.size < 1 << 20) list = fs.readFileSync(path.join(outDir, 'list.txt'), 'utf8'); } catch { return; }
  for (const line of list.split('\n').slice(0, MAX_OUTPUTS)) {
    const [file, from] = line.split('\t');
    if (!/^\d{1,3}\.(jar|aar)$/.test(file || '')) continue;
    const p = path.join(outDir, file);
    let st;
    try { st = fs.lstatSync(p); } catch { continue; }
    const shown = String(from || '').replace(/[^\x21-\x7e]|;/g, '?').slice(0, 200);
    if (!st.isFile()) { yield { unreadable: 'The build step left something other than a file' }; continue; }
    if (st.size > MAX_FILE_BYTES) { yield { unreadable: `The rebuilt file is larger than ${MAX_FILE_BYTES / 2 ** 20} MB` }; continue; }
    yield { path: shown, buf: fs.readFileSync(p) };
  }
}

/**
 * One artifact the way a recipe says (recipes.mjs, ecosystem gradle): the recipe's repository at `ref` instead of
 * what the POM names, its directory, and its commands in the build step instead of publishToMavenLocal. Everything
 * else is rebuildGradle's: the steps, the proxy, the comparison. Takes and returns what a recipe build does
 * (recipe-jobs.mjs): `packages` is one artifact, `rows` its row.
 */
export async function rebuildGradleWithRecipe({ recipe, ref, commit = null, packages, workRoot, fetchImpl = fetch, cli = CONTAINER_CLI, limits = GRADLE_LIMITS, cacheDir = MAVEN_CACHE_DIR }) {
  if (packages.length !== 1) throw new Error('a gradle recipe builds one artifact at a time');
  const [{ name, version }] = packages;
  const source = { repoUrl: recipe.repo, tagOf: async () => ({ ref, commit: isCommit(commit) ? commit : null, unlisted: null }) };
  const row = await rebuildGradle({ name, version, source, workRoot, recipe, fetchImpl, cli, limits, cacheDir });
  return { log: row.log || null, out: row.log ? path.join(path.dirname(row.log), 'out') : null, seconds: row.seconds, rows: [row] };
}
