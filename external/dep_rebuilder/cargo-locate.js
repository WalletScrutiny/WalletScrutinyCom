// Runs inside the sandbox (cargo-sandbox.sh, clone step): where in the checkout is the crate?
//   node -e <this> ROOT DIR NAME
// Prints nothing when DIR holds the Cargo.toml of the crate NAME, else the one directory that
// does (relative to ROOT, "." for the root), else "?" (none, more than one, or one whose path is
// not plain: the path is printed into the log rebuild-cargo.mjs reads, where a directory name
// with a line break in it could say anything, such as another commit).
// Manifests are read as text, never run; links are not followed. No single quote in this file:
// it is passed to node -e in single quotes.
const fs = require("fs"), path = require("path");
const [root, dir, name] = process.argv.slice(1);
// the name of the [package] table: the first `name = "..."` between [package] and the next table
function packageName(file) {
  let text;
  try { if (!fs.lstatSync(file).isFile()) return null; text = fs.readFileSync(file, "utf8"); } catch (e) { return null; }
  if (text.length > 1024 * 1024) return null;
  let inPackage = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (/^\[/.test(line)) { inPackage = /^\[\s*package\s*\]/.test(line); continue; }
    if (!inPackage) continue;
    const m = /^name\s*=\s*(?:"([^"]*)"|\x27([^\x27]*)\x27)/.exec(line);
    if (m) return m[1] !== undefined ? m[1] : m[2];
  }
  return null;
}
const here = path.join(root, dir || ".");
if (packageName(path.join(here, "Cargo.toml")) === name) process.exit(0);
const found = [];
let seen = 0;
(function walk(d, depth) {
  if (depth > 12 || found.length > 1) return;
  let entries;
  try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
  for (const e of entries) {
    if (++seen > 200000) return;
    if (e.isSymbolicLink()) continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) { if (e.name !== ".git" && e.name !== "target" && e.name !== "node_modules") walk(p, depth + 1); }
    else if (e.name === "Cargo.toml" && packageName(p) === name) found.push(path.relative(root, d) || ".");
  }
})(root, 0);
process.stdout.write(found.length === 1 && /^[\w.@\/-]+$/.test(found[0]) ? found[0] : "?");
