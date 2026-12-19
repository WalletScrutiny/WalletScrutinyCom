#!/usr/bin/env node
// dep-rebuilder: rebuild the dependency versions WalletScrutiny wallets ship,
// the most shared first, every build inside a sandbox (see sandbox.mjs and
// README.md). Its database is its own; it reads the published dependency
// export and never touches source_analysis's database.
//
//   node index.mjs sync   [--export URL|DIR] [--releases all|latest]   read the export, count wallets per package version
//   node index.mjs list   [--top N] [--retry] [--scope app|any] [--match TEXT] [--ecosystem npm|cargo|pip|gradle]   what would be built next
//   node index.mjs run    [--top N] [--retry] [--scope app|any] [--min-wallets N] [--match TEXT] [--ecosystem npm|cargo|pip|gradle] [--package name@version | --package cargo:name@version | --package pip:name@version | --package gradle:group:artifact@version]...
//   node index.mjs serve  [--scope app|any] [--min-wallets N]         unattended: sync daily, rebuild one version at a time, forever (the systemd service)
//   node index.mjs site   [--out DIR] [--publish]                      write rebuilds.json for the website; --publish also copies it (DEP_REBUILDER_PUBLISH_TARGET)
//   node index.mjs status                                               tally of results and verdicts
//   node index.mjs verdicts [--verdict V] [--top N]                     results with what they say (db.mjs VERDICTS), most wallets first
//   node index.mjs run --recipe ID [--top N] [--retry]                  build the next N commits a recipe covers
//   node index.mjs try RECIPE.json (--version V | --package name@version...)   run a recipe being written; nothing is saved, the rebuilt tarballs are kept (a Gradle recipe: --package gradle:group:artifact@version, the jars and aars are kept)
//   node index.mjs recipes                                              the recipes in use: recipes/ and those signed by the listed authors
//   node index.mjs publish RECIPE.json                                  sign a recipe (DEP_RECIPE_NSEC) and send it to the relays
import fs from 'fs';
import path from 'path';
import minimist from 'minimist';
import { openDb, saveCandidates, pending, saveRebuild, tally, verdicts, VERDICTS, WORK_DIR, DB_PATH, DATA_DIR, ECOSYSTEMS, labelOf } from './db.mjs';
import { loadRecipes, parseRecipe, covers, planJobs, RECIPE_ECOSYSTEMS } from './recipes.mjs';
import { nextRecipeJob, runRecipeJob } from './recipe-jobs.mjs';
import { rebuildWithRecipe } from './rebuild-recipe.mjs';
import { signedRecipes, recipesInUse, publishRecipe, loadAuthors } from './recipe-events.mjs';
import { lsRemoteTags } from '../source_analysis/sourceIdentity.mjs';
import { serveLoop } from './worker.mjs';
import { removeStaleContainers, removeTree } from './sandbox.mjs';
import { writeFeed, publishFeed } from './site-export.mjs';
import { collectCandidates, EXPORT_BASE } from './candidates.mjs';
import { syncGoogle } from './google.mjs';
import { rebuildNpm, sourceOf } from './rebuild.mjs';
import { rebuildCargo, cargoSourceOf } from './rebuild-cargo.mjs';
import { rebuildPip, pipSourceOf } from './rebuild-pip.mjs';
import { rebuildGradle, rebuildGradleWithRecipe, gradleSourceOf, gradleImageExists, centralBlockedUntil, GRADLE_IMAGE } from './rebuild-gradle.mjs';

// Rootful podman would make a container escape a root compromise of this host.
if (process.getuid() === 0 && !process.env.DEP_REBUILDER_ALLOW_ROOT) {
  console.error('Refusing to run as root: start it as an unprivileged user with rootless podman (README.md). DEP_REBUILDER_ALLOW_ROOT=1 overrides, for tests only.');
  process.exit(1);
}
// A system service has no login session; rootless podman needs the user's runtime directory (lingering user, README).
if (!process.env.XDG_RUNTIME_DIR) process.env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
const argv = minimist(process.argv.slice(2), { boolean: ['retry'], string: ['package', 'match', 'scope', 'export', 'releases', 'out', 'recipe', 'version', 'verdict', 'ecosystem'], default: { top: 10, scope: 'app', releases: 'all' } });
const cmd = argv._[0];
if (argv.ecosystem && !ECOSYSTEMS.includes(argv.ecosystem)) { console.error(`--ecosystem is one of ${ECOSYSTEMS.join(', ')}`); process.exit(1); }
let ecosystem = argv.ecosystem ? [argv.ecosystem] : ECOSYSTEMS; // what list, run and serve take versions of
// Gradle and Maven builds need an image that is built on this host (README, "Maven and Gradle"). Without it run and
// serve leave Maven artifacts alone: every one of them would be saved as failed, and not tried again.
if (['run', 'serve'].includes(cmd) && ecosystem.includes('gradle') && !gradleImageExists()) {
  console.error(`gradle: the image ${GRADLE_IMAGE} is not built on this host (README, "Maven and Gradle"), so Maven artifacts are left out`);
  ecosystem = ecosystem.filter(e => e !== 'gradle');
  if (!ecosystem.length) process.exit(1);
}
const db = openDb();
// What is built right now: while Maven Central is left alone after a "too many requests" (rebuild-gradle.mjs,
// noteCentralBlock), everything but Maven artifacts.
let saidBlocked = 0;
const building = () => {
  const until = ecosystem.includes('gradle') ? centralBlockedUntil() : 0;
  if (!until) return ecosystem;
  if (until !== saidBlocked) { saidBlocked = until; console.error(`gradle: Maven Central answered "too many requests" (HTTP 429), Maven artifacts wait until ${new Date(until).toISOString()}`); }
  return ecosystem.filter(e => e !== 'gradle');
};

/**
 * Rebuild one candidate in the sandbox, keep its log, save the result. Throws when the registry
 * or network cannot be reached, and when the run was told to stop while a build that did not
 * reproduce was going on: a shutdown takes the container down with it, and that is not the
 * package failing.
 */
async function rebuildAndSave(c, { interrupted = () => false } = {}) {
  const label = labelOf(c);
  fs.mkdirSync(path.join(WORK_DIR, 'logs'), { recursive: true });
  const r = c.ecosystem === 'cargo' ? await rebuildCargo({ name: c.name, version: c.version, source: await cargoSourceOf(db, c.name, c.version), workRoot: WORK_DIR })
    : c.ecosystem === 'pip' ? await rebuildPip({ name: c.name, version: c.version, source: await pipSourceOf(db, c.name, c.version), workRoot: WORK_DIR })
      : c.ecosystem === 'gradle' ? await rebuildGradle({ name: c.name, version: c.version, source: await gradleSourceOf(db, c.name, c.version), workRoot: WORK_DIR })
        : await rebuildNpm({ name: c.name, version: c.version, source: await sourceOf(db, c.name, c.version), workRoot: WORK_DIR });
  const kept = path.join(WORK_DIR, 'logs', `${label.replace(/^(cargo|pip|gradle):/, '$1+').replace(/[^a-zA-Z0-9.@+-]/g, '_')}.log`); // (+: no npm package's log has it before the @)
  if (r.log) { // none when nothing was built (not on the registry)
    const scratch = path.dirname(r.log);
    if (fs.existsSync(r.log)) { fs.copyFileSync(r.log, kept); r.log = kept; }
    removeTree(scratch); // the log is kept, the tarball and checkout are not
  }
  if (r.result !== 'reproduced' && interrupted()) throw new Error('stopped while it was building, so this result is not kept');
  saveRebuild(db, r);
  console.log(`${mark(r.result)} ${label}${c.wallets ? ` (${c.wallets} wallets)` : ''} ${r.seconds}s: ${r.note}`);
  return r;
}

// The recipes in use: the files of recipes/, then those signed by the listed authors (recipe-events.mjs).
// A file wins over an event with its id. Events are asked for again after an hour; when no relay
// answers, the ones already known stay.
const fileRecipes = loadRecipes(undefined, { log: (m) => console.error(`recipe not loaded: ${m}`) });
let recipes = fileRecipes, recipesAskedAt = 0;
async function refreshRecipes({ maxAgeMs = 3600 * 1000 } = {}) {
  if (Date.now() - recipesAskedAt < maxAgeMs) return;
  recipesAskedAt = Date.now();
  const signed = await signedRecipes(db, { log: (m) => console.error(m) });
  recipes = recipesInUse(fileRecipes, signed);
}
const recipeKeys = () => recipes.map(r => r.key);
const mark = (result) => ({ reproduced: '✓', unsupported: '–', 'not-covered': '–' }[result] || '✗');
// name@version is an npm package (or of --ecosystem), cargo:name@version a crate, pip:name@version a PyPI package, gradle:group:artifact@version a Maven artifact
const named = (s) => {
  const eco = ECOSYSTEMS.find(e => s.startsWith(`${e}:`));
  const rest = eco ? s.slice(eco.length + 1) : s, at = rest.lastIndexOf('@');
  return { ecosystem: eco || argv.ecosystem || 'npm', name: rest.slice(0, at), version: rest.slice(at + 1), wallets: null };
};

// A recipe is npm's (one build of a commit, every package of it) or Gradle's (one artifact a build, rebuild-gradle.mjs).
const buildOf = (recipe) => (recipe.ecosystem === 'gradle' ? rebuildGradleWithRecipe : rebuildWithRecipe);
const nextJob = (deferred, more = {}) => nextRecipeJob({ db, recipes, listTags: lsRemoteTags, deferred, ecosystems: building(), scope: argv.scope, minWallets: Number(argv['min-wallets'] || 1), log: (m) => console.error(m), ...more });
const runJob = (job, more = {}) => runRecipeJob({ db, job, build: buildOf(job.recipe), workRoot: WORK_DIR, ...more });

async function syncAll() {
  const rows = await collectCandidates({ base: argv.export || EXPORT_BASE, releases: argv.releases, ecosystems: ECOSYSTEMS, log: console.error });
  saveCandidates(db, rows);
  const g = { looked: 0, hits: 0 };
  for (const eco of ECOSYSTEMS) { const one = await syncGoogle(db, { ecosystem: eco, log: console.error }); g.looked += one.looked; g.hits += one.hits; }
  return { candidates: rows.length, google: g, ...tally(db) };
}

if (cmd === 'sync') {
  console.log(JSON.stringify({ db: DB_PATH, ...await syncAll() }));
} else if (cmd === 'list') {
  await refreshRecipes();
  for (const c of pending(db, { ecosystem, limit: Number(argv.top), retry: argv.retry, scope: argv.scope, minWallets: Number(argv['min-wallets'] || 1), recipeKeys: recipeKeys(), match: argv.match })) console.log(`${c.wallets}\t${labelOf(c)}`);
} else if (cmd === 'recipes') {
  await refreshRecipes();
  const authors = loadAuthors();
  for (const r of recipes) console.log(`${r.key}\t${r.repo}\t${r.packages.join(' ')}\t${r.event ? `event ${r.event} by ${authors.find(a => a.pubkey === r.author)?.name || r.author}` : 'recipes/'}`);
} else if (cmd === 'publish') {
  const secret = process.env.DEP_RECIPE_NSEC;
  if (!secret) { console.error('Set DEP_RECIPE_NSEC to the key that signs (nsec or hex). Its public key must be in config/recipe-authors.json for the rebuilder to run the recipe.'); process.exit(1); }
  const r = await publishRecipe(fs.readFileSync(argv._[1], 'utf8'), secret);
  console.log(JSON.stringify({ event: r.event.id, pubkey: r.event.pubkey, relays: r.relays }));
  if (!r.relays.some(x => x.ok)) process.exitCode = 2;
} else if (cmd === 'run' && argv.recipe) {
  await refreshRecipes();
  if (!recipes.some(r => r.id === argv.recipe)) { console.error(`No recipe ${argv.recipe} (have: ${recipes.map(r => r.id).join(', ') || 'none'})`); process.exit(1); }
  let stop = false;
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { stop = true; console.error('stopping after this build'); });
  const done = new Set(), count = {};
  for (let i = 0; i < Number(argv.top) && !stop; i++) {
    await refreshRecipes();
    const job = await nextJob(done, { only: argv.recipe, retry: argv.retry });
    if (!job) break;
    done.add(job.key);
    try { for (const row of await runJob(job, { interrupted: () => stop })) count[row.result] = (count[row.result] || 0) + 1; }
    catch (e) { count.error = (count.error || 0) + 1; console.error(`! ${job.key}: ${e.message}`); }
  }
  console.log(JSON.stringify(count));
} else if (cmd === 'try') {
  // For whoever writes a recipe: run it on named versions, show every package's result, save nothing.
  const recipe = parseRecipe(JSON.parse(fs.readFileSync(argv._[1], 'utf8')));
  const explicit = [].concat(argv.package || []).map(named);
  const stray = explicit.filter(p => p.ecosystem !== recipe.ecosystem);
  if (stray.length) { console.error(`The recipe is for ${recipe.ecosystem}: name its versions ${recipe.ecosystem === 'npm' ? 'name@version' : `${recipe.ecosystem}:group:artifact@version`}.`); process.exit(1); }
  if (recipe.ecosystem === 'gradle' && !gradleImageExists()) { console.error(`gradle: the image ${GRADLE_IMAGE} is not built on this host (README, "Maven and Gradle")`); process.exit(1); }
  const packages = explicit.length ? explicit : db.prepare(`SELECT name, version, wallets FROM candidates WHERE ecosystem = ? AND version = ?`).all(recipe.ecosystem, String(argv.version || '')).filter(c => covers(recipe, c.name, c.version));
  if (!packages.length) { console.error('Nothing to build: name versions with --package name@version, or --version V after a sync (the versions wallets ship).'); process.exit(1); }
  const outside = packages.filter(p => !covers(recipe, p.name, p.version));
  if (outside.length) { console.error(`The recipe does not cover ${outside.map(p => `${p.name}@${p.version}`).join(', ')} (packages, versions).`); process.exit(1); }
  const { jobs, untagged } = planJobs(recipe, packages, await lsRemoteTags(recipe.repo));
  for (const c of untagged) console.log(`✗ ${labelOf({ ...c, ecosystem: recipe.ecosystem })}: The recipe's repository has no tag for this version`);
  const count = { failed: untagged.length };
  // (a Gradle recipe builds one artifact at a time; what it built stays next to the log until the next try of that artifact)
  for (const job of recipe.ecosystem === 'gradle' ? jobs.flatMap(j => j.packages.map(p => ({ ...j, packages: [p] }))) : jobs) {
    // (thrown: nothing was built and nothing is said about the versions, as when Maven Central refuses downloads)
    const r = await buildOf(recipe)({ recipe, ref: job.ref, commit: job.commit, packages: job.packages, workRoot: path.join(WORK_DIR, 'try'), keep: true })
      .catch((e) => { count.error = (count.error || 0) + 1; console.error(`! ${job.packages.map(p => labelOf({ ...p, ecosystem: recipe.ecosystem })).join(', ')}: ${e.message}`); return null; });
    if (!r) continue;
    for (const row of r.rows) { count[row.result] = (count[row.result] || 0) + 1; console.log(`${mark(row.result)} ${labelOf(row)}: ${row.note}`); }
    console.log(recipe.ecosystem === 'gradle'
      ? `== ${job.ref} (${r.rows[0]?.commit || 'not cloned'}) ${r.seconds}s, ${r.rows[0]?.toolchain || 'not built'}; log ${r.log}; what the build made ${r.out}/<n>.jar or .aar, named in ${r.out}/list.txt`
      : `== ${job.ref} (${r.rows[0]?.commit || 'not cloned'}) ${r.seconds}s; log ${r.log}; rebuilt tarballs ${r.out}/<n>.tgz, n = the "== pack <n> <directory>" lines of the log`);
  }
  console.log(JSON.stringify({ recipe: recipe.key, ...count }));
  if (!count.reproduced || count.failed || count['not-covered'] || count.error) process.exitCode = 2;
} else if (cmd === 'run') {
  const wanted = [].concat(argv.package || []).map(named);
  if (!wanted.length) await refreshRecipes();
  const todo = wanted.length ? wanted : pending(db, { ecosystem, limit: Number(argv.top), retry: argv.retry, scope: argv.scope, minWallets: Number(argv['min-wallets'] || 1), recipeKeys: recipeKeys(), match: argv.match });
  fs.mkdirSync(path.join(WORK_DIR, 'logs'), { recursive: true });
  let stop = false;
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { stop = true; console.error('stopping after this package'); });
  const count = {};
  for (const c of todo) {
    if (stop) break;
    try { const r = await rebuildAndSave(c, { interrupted: () => stop }); count[r.result] = (count[r.result] || 0) + 1; }
    catch (e) { count.error = (count.error || 0) + 1; console.error(`! ${labelOf(c)}: ${e.message}`); }
  }
  console.log(JSON.stringify(count));
} else if (cmd === 'serve') {
  let stop = false, wake = null;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stop = true; console.error('stopping after the current package'); wake?.(); });
  const removed = removeStaleContainers();
  if (removed) console.error(`removed ${removed} container(s) left by an earlier run`);
  await serveLoop({
    db, sync: syncAll, step: (c) => rebuildAndSave(c, { interrupted: () => stop }), log: (m) => console.error(m),
    // (recipes are npm's and Gradle's; nextJob takes those of the ecosystems this run builds)
    recipes: ecosystem.some(e => RECIPE_ECOSYSTEMS.includes(e)) ? { next: async (deferred) => { await refreshRecipes(); return nextJob(deferred); }, run: (job) => runJob(job, { interrupted: () => stop }), keys: recipeKeys } : null,
    publish: process.env.DEP_REBUILDER_PUBLISH_TARGET ? async () => publishFeed(db, path.join(DATA_DIR, 'site')) : null,
    scope: argv.scope, minWallets: Number(argv['min-wallets'] || 1), ecosystem: building,
    shouldStop: () => stop,
    sleep: (ms) => new Promise(res => { if (stop) return res(); const t = setTimeout(res, ms); wake = () => { clearTimeout(t); res(); }; }),
  });
} else if (cmd === 'site') {
  const dir = argv.out || path.join(DATA_DIR, 'site');
  console.log(JSON.stringify(argv.publish ? publishFeed(db, dir) : { rows: writeFeed(db, dir), dir }));
} else if (cmd === 'verdicts') {
  if (argv.verdict && !VERDICTS.includes(argv.verdict)) { console.error(`--verdict is one of ${VERDICTS.join(', ')}`); process.exit(1); }
  for (const r of verdicts(db, { verdict: argv.verdict || null, limit: Number(argv.top) })) console.log(`${r.wallets}\t${r.verdict}\t${labelOf(r)}\t${r.note || ''}`);
} else if (cmd === 'status') {
  console.log(JSON.stringify(tally(db), null, 2));
} else {
  console.error(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 17).join('\n'));
  process.exit(1);
}
