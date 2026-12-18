# Runs inside the sandbox (pip-sandbox.sh, clone step), with the python3 of the image -I:
#   python3 -I -c <this> ROOT NAME OUT
# Finds the project NAME in the checkout ROOT and writes down, into OUT, what it asks for to be
# built: requires.txt (its build requirements, one per line), backend and backend-path.
# Every file of the repository is read as text or as data (TOML, INI); nothing of it is run or
# imported. What is written is checked first, because the tools step hands requires.txt to the
# installer while it has a network: a requirement may only name a package of the index, never an
# address, a path or an option.
# Prints "== project directory: DIR" (relative to ROOT, "." for the root; "?" when it cannot be
# told), which rebuild-pip.mjs reads from this step only, and one "Error: ..." line when it stops.
# No single quote in this file: it is passed to python3 -c in single quotes.
import configparser, os, re, sys, tomllib

root, name, out = sys.argv[1], sys.argv[2], sys.argv[3]
MAX_BYTES = 1024 * 1024
fold = lambda n: re.sub(r"[-_.]+", "-", str(n)).lower()  # PEP 503: one package, however it is spelt
PLAIN_PATH = re.compile(r"[A-Za-z0-9_.@/+-]+")  # (used with fullmatch: "$" would let a line break at the end pass)


def stop(why):
    print("Error: " + why)
    sys.exit(3)


def text_of(path):
    try:
        if os.path.islink(path) or not os.path.isfile(path) or os.path.getsize(path) > MAX_BYTES:
            return None
        with open(path, "rb") as f:
            return f.read().decode("utf-8", errors="replace")
    except OSError:
        return None


def toml_of(path):
    text = text_of(path)
    if text is None:
        return None
    try:
        return tomllib.loads(text)
    except (tomllib.TOMLDecodeError, RecursionError):
        return None


def table(doc, *keys):
    for k in keys:
        doc = doc.get(k) if isinstance(doc, dict) else None
    return doc if isinstance(doc, dict) else {}


def names_of(d):
    """The names the build files of a directory give the project, each as a text."""
    found = []
    doc = toml_of(os.path.join(d, "pyproject.toml")) or {}
    for t in (table(doc, "project"), table(doc, "tool", "poetry"), table(doc, "tool", "flit", "metadata")):
        for key in ("name", "module", "dist-name"):
            if isinstance(t.get(key), str):
                found.append(t[key])
    cfg = text_of(os.path.join(d, "setup.cfg"))
    if cfg is not None:
        parser = configparser.RawConfigParser(strict=False, interpolation=None)
        try:
            parser.read_string(cfg)
            if parser.has_option("metadata", "name"):
                found.append(parser.get("metadata", "name").strip())
        except (configparser.Error, RecursionError):
            pass
    setup = text_of(os.path.join(d, "setup.py"))
    if setup is not None:
        found += [m.group(2) for m in re.finditer(r"\bname\s*=\s*([\x27\x22])([A-Za-z0-9][A-Za-z0-9._-]*)\1", setup)]
    return found


# The project: the directory whose build files name it, the one closest to the root. When
# none says the name in a way that can be read without running it (a setup.py that computes
# it), the root, when it has build files at all.
wanted, hits, with_files, seen = fold(name), [], [], 0
for d, dirs, files in os.walk(root, followlinks=False):
    depth = 0 if d == root else os.path.relpath(d, root).count(os.sep) + 1
    dirs[:] = sorted(x for x in dirs if x not in (".git", "node_modules") and not os.path.islink(os.path.join(d, x))) if depth < 8 else []
    seen += 1 + len(files)
    if seen > 200000:
        break
    if not any(f in files for f in ("pyproject.toml", "setup.py", "setup.cfg")):
        continue
    with_files.append((depth, d))
    if any(fold(n) == wanted for n in names_of(d)):
        hits.append((depth, d))
hits.sort()
if hits and (len(hits) == 1 or hits[0][0] < hits[1][0]):
    project = hits[0][1]
elif not hits and any(d == root for _, d in with_files):
    project = root
elif not hits and len(with_files) == 1:
    project = with_files[0][1]
else:
    project = None
rel = os.path.relpath(project, root) if project else "?"
if not PLAIN_PATH.fullmatch(rel) or ".." in rel.split("/") or rel.startswith("/"):
    rel = "?"  # the line below is read by the host: a directory name with a line break in it could say anything
print("== project directory: " + rel)
if rel == "?":
    sys.exit(0)

# What the project asks for to be built (PEP 518). Without the table: setuptools and wheel, as pip
# assumes (of any version: the tools step takes the ones of the release day).
build = table(toml_of(os.path.join(project, "pyproject.toml")) or {}, "build-system")
requires = build.get("requires", ["setuptools", "wheel"] if "build-backend" not in build else [])
backend = build.get("build-backend", "setuptools.build_meta:__legacy__")
backend_path = build.get("backend-path", [])
if not isinstance(requires, list) or len(requires) > 100 or not all(isinstance(r, str) for r in requires):
    stop("the build requirements of the project are not a list of texts")
# A package of the index with versions and markers, and nothing else: no "name @ address", no
# path, no option (a line of a requirements file that starts with a dash is one), no second line.
REQUIREMENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9 ._,\[\]<>=!~*+;()\x27\x22-]*")
for r in requires:
    if not REQUIREMENT.fullmatch(r.strip()) or len(r) > 300:
        stop("a build requirement of the project is not a plain package of the index")
if not isinstance(backend, str) or not re.fullmatch(r"[A-Za-z_]\w*(\.[A-Za-z_]\w*)*(:[A-Za-z_]\w*(\.[A-Za-z_]\w*)*)?", backend, re.ASCII) or len(backend) > 200:
    stop("the build backend of the project is not a module name")
if not isinstance(backend_path, list) or len(backend_path) > 20 or not all(
        isinstance(p, str) and PLAIN_PATH.fullmatch(p) and ".." not in p.split("/") and not p.startswith("/") for p in backend_path):
    stop("the backend path of the project is not a list of plain paths inside it")

# meson-python asks for ninja only once it runs, when the machine has none: there is no network then.
if backend.split(":")[0] == "mesonpy" and not any(fold(re.split(r"[^A-Za-z0-9._-]", r.strip())[0]) == "ninja" for r in requires):
    requires = requires + ["ninja"]
with open(os.path.join(out, "requires.txt"), "x") as f:
    f.write("".join(r.strip() + "\n" for r in requires))
with open(os.path.join(out, "backend"), "x") as f:
    f.write(backend + "\n")
with open(os.path.join(out, "backend-path"), "x") as f:
    f.write("".join(p + "\n" for p in backend_path))
print("== build backend: " + backend + (" (the project names none)" if "build-backend" not in build else ""))
print("== build requirements: " + ", ".join(r.strip() for r in requires))
