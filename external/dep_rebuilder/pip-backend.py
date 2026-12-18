# Runs inside the sandbox (pip-sandbox.sh, build step, no network), with the Python of the tools
# step, in the project directory:
#   python -c <this> sdist|wheel OUTDIR
# Calls the build backend the project names (PEP 517), as `python -m build` and pip do: this is
# where the code of the repository runs. BACKEND and BACKEND_PATH are what the clone step wrote
# down. Prints "== built FILE" with the name of the file the backend left in OUTDIR.
# The setuptools of before 2019 has no such backend: a project that names none was built by its
# setup.py then, and is here, when the setuptools of its day turns out to be one of those.
# No single quote in this file: it is passed to python -c in single quotes.
import importlib, os, subprocess, sys

kind, outdir = sys.argv[1], os.path.abspath(sys.argv[2])
os.makedirs(outdir, exist_ok=True)
# `python -c` puts the current directory first on the module path; the tools that call a backend
# do not (a project that wants its own directory there says so as backend-path, or uses the
# legacy backend of setuptools, which adds it itself).
sys.path[:] = [p for p in sys.path if p not in ("", os.getcwd())]
for p in reversed([x for x in os.environ.get("BACKEND_PATH", "").split(":") if x]):
    sys.path.insert(0, os.path.abspath(p))
module, _, attr = os.environ["BACKEND"].partition(":")
try:
    backend = importlib.import_module(module)
    for a in attr.split(".") if attr else []:
        backend = getattr(backend, a)
except (ImportError, AttributeError):
    if os.environ["BACKEND"] != "setuptools.build_meta:__legacy__" or not os.path.isfile("setup.py"):
        raise
    print("== setuptools without a build backend: running setup.py")
    command = ["bdist_wheel"] if kind == "wheel" else ["sdist", "--formats=gztar"]
    sys.exit(subprocess.call([sys.executable, "setup.py"] + command + ["--dist-dir", outdir]))
# What the backend would have installed on top before it builds (PEP 517). There is no network
# here to get it with: it is said in the log, and the build shows whether it was needed.
more = getattr(backend, "get_requires_for_build_" + kind, None)
if more:
    print("== the backend also asks for: " + (", ".join(str(r) for r in more()) or "nothing"))
hook = getattr(backend, "build_wheel" if kind == "wheel" else "build_sdist")
print("== built " + str(hook(outdir)))
