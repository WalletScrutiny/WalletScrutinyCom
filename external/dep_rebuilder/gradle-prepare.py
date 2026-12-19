# Runs in the clone step of a Gradle or Maven build (gradle-sandbox.sh), with python3 -I: reads the checkout
# as text, runs nothing of it, follows no link. Says, one line each, what rebuild-gradle.mjs takes from this step:
#   == tool gradle | maven              which build: the Gradle wrapper, else a pom.xml at the top
#   == project directory: <dir>         where the build starts (the directory of gradlew)
#   == gradle <version>                 the Gradle the wrapper names, when it is an official distribution
#   == gradle sha256 <hex>              the checksum the wrapper names for it, when it names one
#   == jdk <n> (<why>)                  the JDK to build with
#   == jdk also <n>                     another JDK to try when the classes come out different
#   == env <NAME>                       a variable the build scripts read that looks like a credential
# Arguments: the checkout, then the JDK the published file names (0: none) and why, then "maven" when the
# published file says Maven made it, then the directory a recipe names as the start of the build (none: found
# here). Has no single quote: it is passed to python -c in single quotes.
import os, re, sys

src, hint_jdk, hint_why, made_by = sys.argv[1], int(sys.argv[2] or 0), sys.argv[3], sys.argv[4]
at = sys.argv[5] if len(sys.argv) > 5 else ""
JDKS = [8, 11, 17, 21, 25]  # the JDKs of the build image (dep-rebuilder-jdk.Containerfile)
SKIP = re.compile(r"^(examples?|samples?|demos?|tests?|docs?|\.(?!github$).*|node_modules|build)$", re.I)
MAX_READ = 1 << 20


def read(path):
    full = os.path.join(src, path)
    if os.path.islink(full) or not os.path.isfile(full):
        return ""
    with open(full, "rb") as f:
        return f.read(MAX_READ).decode("utf-8", "replace")


def files(depth):
    out, root_depth = [], src.rstrip("/").count("/")
    for root, dirs, names in os.walk(src):
        level = root.rstrip("/").count("/") - root_depth
        dirs[:] = sorted(d for d in dirs if d.isprintable() and not SKIP.match(d) and not os.path.islink(os.path.join(root, d))) if level < depth else []
        for n in sorted(names):
            if n.isprintable():  # (a name with a line break in it would print a line of its own)
                out.append(os.path.relpath(os.path.join(root, n), src))
        if len(out) > 20000:
            break
    return out


def fit(n):
    # the JDK of the image that is the same or the next newer
    return next((j for j in JDKS if j >= n), JDKS[-1])


every = files(3)
wrappers = sorted((p for p in every if os.path.basename(p) == "gradlew" and not os.path.islink(os.path.join(src, p))), key=lambda p: (p.count("/"), p))
plain = lambda f: os.path.isfile(os.path.join(src, f)) and not os.path.islink(os.path.join(src, f))
pom = plain("pom.xml")
gradle_build = any(plain(f) for f in ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"])
if at:
    # A recipe says where its Gradle build starts: that directory of the checkout, reached through no link.
    inside = not os.path.isabs(at) and os.path.realpath(os.path.join(src, at)) == os.path.join(os.path.realpath(src), at)
    here = lambda f: plain(os.path.join(at, f))
    if not (inside and os.path.isdir(os.path.join(src, at)) and any(here(f) for f in ["gradlew", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"])):
        print("== tool none")
        sys.exit(0)
    tool, where = "gradle", at
    wrappers = [os.path.join(at, "gradlew")] if here("gradlew") else []
elif pom and (made_by == "maven" or not (wrappers or gradle_build)):
    tool, where = "maven", "."
elif wrappers:
    tool, where = "gradle", os.path.dirname(wrappers[0]) or "."
elif gradle_build:
    tool, where = "gradle", "."
else:
    print("== tool none")
    sys.exit(0)
print("== tool " + tool)
print("== project directory: " + where)

gradle = None
NO_WRAPPER = "8.14.3"  # the last Gradle 8: for a build without a wrapper that names none in its CI either
if tool == "gradle" and not wrappers:
    named = None
    for p in sorted(p for p in every if re.match(r"^\.github/workflows/[^/]+\.ya?ml$", p)):
        named = named or re.search(r"gradle-version:\s*[\"\x27]?(\d+(?:\.\d+){1,2})\b", read(p))
    gradle = named.group(1) if named else NO_WRAPPER
    print("== gradle " + gradle)
    print("== gradle without a wrapper: " + ("named in CI" if named else "none named"))
elif tool == "gradle":
    props = read(os.path.join(where, "gradle/wrapper/gradle-wrapper.properties"))
    url = re.search(r"^distributionUrl\s*[=:]\s*(\S+)", props, re.M)
    plain = url and re.match(r"^https\\?://services\.gradle\.org/distributions/gradle-(\d+(?:\.\d+){1,2}(?:-rc-\d+)?)-(?:bin|all)\.zip$", url.group(1))
    if plain:
        gradle = plain.group(1)
        print("== gradle " + gradle)
        sum_ = re.search(r"^distributionSha256Sum\s*[=:]\s*([0-9a-f]{64})\s*$", props, re.M)
        if sum_:
            print("== gradle sha256 " + sum_.group(1))


def jdk():
    if hint_jdk:
        return hint_jdk, hint_why
    for f in ["jitpack.yml", ".travis.yml"]:
        m = re.search(r"(?:openjdk|oraclejdk|jdk)[-_ :]*(?:1\.)?(\d{1,2})\b", read(f))
        if m:
            return int(m.group(1)), f
    m = re.search(r"(?:1\.)?(\d{1,2})(?:[.+-]|\s|$)", read(".java-version").strip())
    if m:
        return int(m.group(1)), ".java-version"
    for f in [".sdkmanrc", ".tool-versions"]:  # (their java line only: they name other tools too)
        m = re.search(r"^\s*java[=\s]+(?:[a-z]+-)?(?:1\.)?(\d{1,2})(?:[.+-]|\s|$)", read(f), re.M)
        if m:
            return int(m.group(1)), f
    flows = sorted((p for p in every if re.match(r"^\.github/workflows/[^/]+\.ya?ml$", p)), key=lambda p: (0 if re.search("release|publish|deploy", p) else 1, p))
    for p in flows:
        m = re.search(r"java-version:\s*[\"\x27]?(?:1\.)?(\d{1,2})\b", read(p))
        if m:
            return int(m.group(1)), os.path.basename(p)
    listed = []  # matrices: the oldest JDK of them all
    for p in flows:
        for m in re.finditer(r"\bjava(?:-version|_version)?:\s*\[([^\]\n]{1,200})\]", read(p)):
            listed += [(int(x), os.path.basename(p)) for x in re.findall(r"(?:1\.)?(\d{1,2})\b", m.group(1)) if 6 <= int(x) <= 40]
    if listed:
        j, where = min(listed)
        return j, where + " matrix"
    if gradle:
        v = tuple(int(x) for x in gradle.split("-")[0].split(".")[:2])
        return (8 if v < (5, 0) else 11 if v < (7, 0) else 17), "Gradle " + gradle
    return 11, "nothing names one"


def newest_for_gradle():
    # The newest JDK of the image the Gradle can run on (the compatibility matrix of Gradle), else None.
    if not gradle:
        return None
    v = tuple(int(x) for x in gradle.split("-")[0].split(".")[:2])
    return 8 if v < (5, 0) else 11 if v < (7, 3) else 17 if v < (8, 5) else 21 if v < (9, 1) else 25


cap = newest_for_gradle()
n, why = jdk()
chosen = fit(n)
if cap and chosen > cap:
    chosen, why = cap, "%s says %d, Gradle %s runs on %d at the newest" % (why, n, gradle, cap)
elif chosen != n:
    why = "%s says %d" % (why, n)
print("== jdk %d (%s)" % (chosen, why))
# Others to try when the classes come out different: every JDK the workflows name (a matrix too), oldest first,
# else the neighbours of a guess. None when the published file names its JDK.
if not hint_jdk:
    named = []
    for p in sorted(p for p in every if re.match(r"^\.github/workflows/[^/]+\.ya?ml$", p)):
        text = read(p)
        for m in re.finditer(r"\bjava(?:-version|_version)?:\s*\[([^\]\n]{1,200})\]", text):
            named += [int(x) for x in re.findall(r"(?:1\.)?(\d{1,2})\b", m.group(1))]
        named += [int(x) for x in re.findall(r"java-version:\s*[\"\x27]?(?:1\.)?(\d{1,2})\b", text)]
    also = sorted({fit(j) for j in named if 6 <= j <= 40} - {chosen})
    if not also:
        also = {8: [11], 11: [17], 17: [11, 21], 21: [17]}.get(chosen, [])
    for j in [j for j in also if not cap or j <= cap][:3]:
        print("== jdk also %d" % j)

names = set()
for p in every:
    if p.endswith((".gradle", ".kts", ".properties")) or os.path.basename(p) == "pom.xml":
        names |= set(re.findall(r"getenv\(\s*[\"\x27]([A-Z][A-Z0-9_]{0,60}(?:USER|USERNAME|PASS|PASSWORD|KEY|TOKEN|SECRET|STAGING|PROFILE)[A-Z0-9_]{0,30})[\"\x27]", read(p)))
for name in sorted(names)[:50]:
    print("== env " + name)
