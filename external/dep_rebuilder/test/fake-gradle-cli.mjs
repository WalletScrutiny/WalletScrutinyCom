#!/usr/bin/env node
// Stands in for podman in the Gradle tests: reads the arguments rebuild-gradle.mjs passes and does what
// FAKE_GRADLE says, a JSON object:
//   clone      'fails'; lines: what the clone step prints after the commit (default: a Gradle 8.7 wrapper, JDK 11)
//   tools      'fails'
//   build      { "<JDK>/<TASK>": { log, exit, out: [..], after } } per try ('' TASK for Maven and for a recipe), default { exit 0, out: ['published'] }.
//              after: what the script says after the build's exit code (the Java of a recipe's last gradle call).
//              out: names of FAKE_<NAME> files (published, other, ...) the build leaves, or 'link' for a symbolic link.
//   downloaded true: the build's Gradle cache gets the published file, as if it was downloaded
//   proxy      lines the proxy prints
//   certificate  the certificate the proxy says it answers under (default: none); cacheSaid: its count of requests
//   proxyDead  true: the proxy never says it is ready
//   noImage    true: the image of the build is not on this host
// Every call is a line of FAKE_CALLS: { cmd, ...environment, network, out, proxy }.
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const record = (o) => fs.appendFileSync(process.env.FAKE_CALLS, `${JSON.stringify(o)}\n`);
if (args[0] === 'network') {
  const subnet = args.includes('--subnet') ? args[args.indexOf('--subnet') + 1] : null;
  record({ cmd: 'network', sub: args[1], internal: args.includes('--internal'), noDns: args.includes('--disable-dns'), subnet, name: args[args.length - 1], to: args[1] === 'connect' ? args[2] : null });
  process.exit(0);
}
if (args[0] === 'image') process.exit(JSON.parse(process.env.FAKE_GRADLE || '{}').noImage ? 1 : 0); // image inspect: is the build's image there
if (args[0] !== 'run') process.exit(0); // rm -f of a container
const env = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '-e' ? [a.split(/=(.*)/s).slice(0, 2)] : [])));
const mount = (inside) => args.find((a, i) => args[i - 1] === '-v' && a.endsWith(`:${inside}:rw`))?.slice(0, -`:${inside}:rw`.length);
const network = args.includes('--network') ? args[args.indexOf('--network') + 1] : 'default';
const image = args[args.indexOf('bash') - 1];
const f = JSON.parse(process.env.FAKE_GRADLE || '{}');
if (env.PROXY && !env.PHASE) {
  record({ cmd: 'proxy', network, ip: args[args.indexOf('--ip') + 1], allowed: env.ALLOWED_HOSTS, cached: env.CACHED_HOSTS, gone: env.GONE_HOSTS, cache: mount('/cache') });
  if (!f.proxyDead) fs.writeFileSync(path.join(mount('/work'), 'ready.json'), JSON.stringify({ certificate: f.certificate ?? null }));
  if (f.cacheSaid) fs.writeFileSync(path.join(mount('/work'), 'cache.json'), JSON.stringify(f.cacheSaid));
  console.log(['== proxy listening', ...(f.proxy ?? [])].join('\n'));
  process.exit(0);
}
const opt = (o) => (args.includes(o) ? args[args.indexOf(o) + 1] : null);
record({ cmd: 'run', ...env, network, image, out: Boolean(mount('/out')), cache: Boolean(mount('/cache')), addHost: opt('--add-host'), dns: opt('--dns') });

if (env.PHASE === 'clone') {
  if (f.clone === 'fails') { console.log('fatal: unable to access the repository'); process.exit(128); }
  console.log(`commit ${'c'.repeat(40)} 2026-01-01T00:00:00+00:00`);
  console.log((f.lines ?? ['== tool gradle', '== project directory: .', '== gradle 8.7', '== jdk 11 (ci.yml)', '== env OSSRH_PASSWORD']).join('\n'));
} else if (env.PHASE === 'tools') {
  if (f.tools === 'fails') { console.log('Error: the Gradle 8.7 download does not have the expected checksum'); process.exit(3); }
  console.log(`== gradle ${env.GRADLE} checked and unpacked`);
} else if (env.PHASE === 'build') {
  const how = f.build?.[`${env.JDK}/${env.TASK}`] ?? { exit: 0, out: ['published'] };
  const out = mount('/out');
  for (const e of fs.readdirSync(out)) fs.rmSync(path.join(out, e), { force: true });
  if (how.log) console.log(how.log);
  if (f.downloaded) {
    const [group, artifact] = env.NAME.split(':');
    const dir = path.join(mount('/work'), 'dr', 'gradle-home', 'caches', 'modules-2', 'files-2.1', group, artifact, '1.0', 'abc');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(process.env.FAKE_PUBLISHED, path.join(dir, `${artifact}-1.0.${process.env.FAKE_EXT || 'jar'}`));
  }
  const list = [];
  for (const [i, name] of (how.out ?? []).entries()) {
    const file = `${i + 1}.${process.env.FAKE_EXT || 'jar'}`;
    if (name === 'link') fs.symlinkSync(process.env.FAKE_PUBLISHED, path.join(out, file));
    else fs.copyFileSync(process.env[`FAKE_${name.toUpperCase()}`], path.join(out, file));
    list.push(`${file}\tb/lib/build/libs/${name}.jar`);
  }
  if (list.length) fs.writeFileSync(path.join(out, 'list.txt'), `${list.join('\n')}\n`);
  console.log(`== build exit ${how.exit ?? 0}`);
  if (how.after) console.log(how.after);
  if (!list.length) { console.log('Error: the build left no jar or aar'); process.exit(1); }
}
