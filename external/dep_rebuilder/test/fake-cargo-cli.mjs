#!/usr/bin/env node
// Stands in for podman in the cargo tests: reads the arguments rebuild-cargo.mjs passes and
// does what FAKE_CARGO says, a JSON object:
//   clone      'fails'; 'no-commit' = prints no commit line
//   directory  what the clone step says the crate's directory is ('?' = not exactly one)
//   toolchain  what the clone step says the repository's toolchain file names ('1.60')
//   packs      { "1.75": 'published' | 'other' | 'rewritten' | 'commented' | 'fails' | 'none' | 'link' | 'garbage' | 'hangs' | 'claims' } per cargo
//              version asked for, default 'published'. 'claims' = packs the other crate and prints lines of the clone step.
//              'rewritten' = the published files with another Cargo.toml (FAKE_REWRITTEN_CRATE); 'commented' = with
//              the published Cargo.toml under another comment (FAKE_COMMENTED_CRATE).
//   nogit      'published' | 'far' | 'link' | 'garbage': what is left as the crate packed outside git, when that is asked for (NOGIT=1)
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
if (args[0] !== 'run') process.exit(0); // rm -f of a container
const env = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '-e' ? [a.split(/=(.*)/s).slice(0, 2)] : [])));
const mount = (inside) => args.find((a, i) => args[i - 1] === '-v' && a.endsWith(`:${inside}:rw`))?.slice(0, -`:${inside}:rw`.length);
const network = args.includes('--network') ? args[args.indexOf('--network') + 1] : 'default';
fs.appendFileSync(process.env.FAKE_CALLS, `${JSON.stringify({ ...env, network, out: Boolean(mount('/out')) })}\n`);
const f = JSON.parse(process.env.FAKE_CARGO || '{}');

if (env.PHASE === 'clone') {
  if (f.clone === 'fails') { console.log('fatal: unable to access the repository'); process.exit(128); }
  if (f.clone !== 'no-commit') console.log(`commit ${'c'.repeat(40)} 2026-01-01T00:00:00+00:00`);
  if (f.directory) console.log(`== package directory: ${f.directory}`);
  if (f.toolchain) console.log(`== toolchain file: ${f.toolchain}`);
} else if (env.PHASE === 'package') {
  const how = f.packs?.[env.CARGOV] ?? 'published', out = path.join(mount('/out'), `${env.NAME}-${env.VERSION}.crate`);
  console.log(`== cargo ${env.CARGOV}.0 (abcdef012 2026-01-01)`);
  if (how === 'hangs') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  if (how === 'fails') { console.log('error: failed to parse manifest at `/work/src/Cargo.toml`'); process.exit(101); }
  if (how === 'claims') { console.log(`commit ${'d'.repeat(40)} says cargo`); console.log('== package directory: elsewhere'); console.log('== toolchain file: 1.40'); }
  if (how === 'rewritten') fs.copyFileSync(process.env.FAKE_REWRITTEN_CRATE, out);
  if (how === 'commented') fs.copyFileSync(process.env.FAKE_COMMENTED_CRATE, out);
  if (how === 'published') fs.copyFileSync(process.env.FAKE_CRATE, out);
  if (how === 'other' || how === 'claims') fs.copyFileSync(process.env.FAKE_OTHER_CRATE, out);
  if (how === 'far') fs.copyFileSync(process.env.FAKE_FAR_CRATE, out);
  if (how === 'link') fs.symlinkSync(process.env.FAKE_CRATE, out);
  if (how === 'garbage') fs.writeFileSync(out, 'not a crate');
  const outside = path.join(mount('/out'), `${env.NAME}-${env.VERSION}.nogit.crate`);
  if (env.NOGIT === '1' && f.nogit === 'published') fs.copyFileSync(process.env.FAKE_CRATE, outside);
  if (env.NOGIT === '1' && f.nogit === 'far') fs.copyFileSync(process.env.FAKE_FAR_CRATE, outside);
  if (env.NOGIT === '1' && f.nogit === 'link') fs.symlinkSync(process.env.FAKE_CRATE, outside);
  if (env.NOGIT === '1' && f.nogit === 'garbage') fs.writeFileSync(outside, 'not a crate');
  if (f.nogit === 'unasked') fs.copyFileSync(process.env.FAKE_CRATE, outside); // left where nobody asked for it
}
