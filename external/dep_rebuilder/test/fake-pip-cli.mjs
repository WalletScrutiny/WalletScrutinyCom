#!/usr/bin/env node
// Stands in for podman in the pip tests: reads the arguments rebuild-pip.mjs passes and does
// what FAKE_PIP says, a JSON object:
//   clone      'fails'; 'no-commit' = prints no commit line
//   directory  what the clone step says the project's directory is (default '.'; '?' = not exactly one; 'none' = says nothing)
//   tools      { "<PINS>": 'fails' | 'hangs' } per list of pinned tools asked for ('' = none), default: installs
//   build      'fails' | 'hangs' | 'claims' (prints lines of the clone step, and builds)
//   out        { "via-sdist.whl" | "direct.whl" | "sdist.tar.gz": 'published' | 'other' | 'record' | 'far' | 'unix' | 'link' | 'garbage' | 'none' }
//              what the build leaves under that name. Default: 'published' for via-sdist.whl and sdist.tar.gz, 'none' for direct.whl.
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
if (args[0] !== 'run') process.exit(0); // rm -f of a container
const env = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '-e' ? [a.split(/=(.*)/s).slice(0, 2)] : [])));
const mount = (inside) => args.find((a, i) => args[i - 1] === '-v' && a.endsWith(`:${inside}:rw`))?.slice(0, -`:${inside}:rw`.length);
const network = args.includes('--network') ? args[args.indexOf('--network') + 1] : 'default';
fs.appendFileSync(process.env.FAKE_CALLS, `${JSON.stringify({ ...env, network, out: Boolean(mount('/out')) })}\n`);
const f = JSON.parse(process.env.FAKE_PIP || '{}');
const hang = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);

if (env.PHASE === 'clone') {
  if (f.clone === 'fails') { console.log('fatal: unable to access the repository'); process.exit(128); }
  if (f.clone !== 'no-commit') console.log(`commit ${'c'.repeat(40)} 2026-01-01T00:00:00+00:00`);
  if (f.directory !== 'none') console.log(`== project directory: ${f.directory ?? '.'}`);
  console.log('== build backend: setuptools.build_meta');
} else if (env.PHASE === 'tools') {
  const how = f.tools?.[env.PINS];
  console.log('== python 3.12.8');
  if (how === 'hangs') hang();
  if (how === 'fails') { console.log('  × No solution found when resolving dependencies:'); process.exit(1); }
  console.log('Installed 3 packages in 9ms\n + packaging==24.0\n + setuptools==69.0.3\n + wheel==0.42.0');
} else if (env.PHASE === 'build') {
  if (f.build === 'hangs') hang();
  if (f.build === 'fails') { console.log('Traceback (most recent call last):\n  File "<string>", line 20, in <module>\nModuleNotFoundError: No module named \'Cython\'\nError: the build left no file'); process.exit(1); }
  if (f.build === 'claims') { console.log(`commit ${'d'.repeat(40)} says the build`); console.log('== project directory: elsewhere'); console.log(' + setuptools==1.0.0'); }
  const from = { published: process.env.FAKE_PUBLISHED, other: process.env.FAKE_OTHER, record: process.env.FAKE_RECORD, far: process.env.FAKE_FAR, unix: process.env.FAKE_UNIX };
  for (const name of ['via-sdist.whl', 'direct.whl', 'sdist.tar.gz']) {
    const how = f.out?.[name] ?? (name === 'direct.whl' ? 'none' : 'published'), out = path.join(mount('/out'), name);
    if ((env.KIND === 'wheel') !== name.endsWith('.whl') && !f.out?.[name]) continue;
    if (from[how]) fs.copyFileSync(from[how], out);
    if (how === 'link') fs.symlinkSync(process.env.FAKE_PUBLISHED, out);
    if (how === 'garbage') fs.writeFileSync(out, 'not an archive');
  }
}
