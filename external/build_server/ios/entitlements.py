#!/usr/bin/env python3
"""Read the entitlements an IPA carries, for verify.mjs.

  entitlements.py <ipa> [--declared-only]

Entitlements are the powers an app is granted (keychain groups, app groups,
associated domains, push, iCloud, ...). They live in the code signature, which
the comparer leaves out, so they are compared on their own. Prints JSON:

  {"bundles": [{"path": "Demo.app", "bundle_id": "...", "entitlements": {...} or null}],
   "declared": [{"name": "Demo.app", "entitlements": {...}} or {"name": ..., "error": "..."}],
   "problems": ["..."]}

- bundles: every app, app extension and XPC service in Payload/, with the
  entitlements in its executable's signature (null when it carries none). This
  is the half read from the store copy.
- declared: the files in the IPA's Entitlements/ folder, by name without
  ".entitlements". The workflow puts there the entitlements files the build
  script left next to the app. This is the half read from the rebuild, with
  --declared-only, which leaves its executables unread: they come from a build
  script.
- problems: what could not be read.

A plist value that JSON has no type for is written as {"integer": "12"},
{"real": "1.5"}, {"data": "<base64>"} or {"date": "<ISO 8601>"}, so that an
integer never equals a string. (A dictionary of that very shape in the
source's file would equal such a value; the key still has to be declared.)

The rebuild's files come from a build script: one that nests too deep or
expands to too many values (a binary plist can use one array many times) is
refused, not read.
"""
import base64
import datetime
import json
import plistlib
import struct
import sys
import zipfile

MH_MAGIC_64 = 0xFEEDFACF
FAT_MAGIC = 0xCAFEBABE
FAT_MAGIC_64 = 0xCAFEBABF
CPU_TYPE_ARM64 = 0x0100000C
LC_CODE_SIGNATURE = 0x1D
CSMAGIC_EMBEDDED_SIGNATURE = 0xFADE0CC0
CSMAGIC_EMBEDDED_ENTITLEMENTS = 0xFADE7171
CSMAGIC_EMBEDDED_DER_ENTITLEMENTS = 0xFADE7172

BUNDLE_SUFFIXES = (".app", ".appex", ".xpc")
DECLARED_FOLDER = "Entitlements/"
DECLARED_SUFFIX = ".entitlements"
DECLARED_MAX_BYTES = 1024 * 1024
MAX_DEPTH = 32
MAX_VALUES = 100_000


def plain_json(value, budget=None, depth=0):
    budget = budget if budget is not None else [MAX_VALUES]
    budget[0] -= 1
    if budget[0] < 0:
        raise ValueError(f"more than {MAX_VALUES} values")
    if depth > MAX_DEPTH:
        raise ValueError(f"nested more than {MAX_DEPTH} deep")
    if isinstance(value, dict):
        return {str(key): plain_json(item, budget, depth + 1) for key, item in value.items()}
    if isinstance(value, list):
        return [plain_json(item, budget, depth + 1) for item in value]
    if isinstance(value, (str, bool)):
        return value
    if isinstance(value, int):
        return {"integer": str(value)}
    if isinstance(value, float):
        return {"real": repr(value)}
    if isinstance(value, bytes):
        return {"data": base64.b64encode(value).decode()}
    if isinstance(value, datetime.datetime):
        return {"date": value.isoformat()}
    raise ValueError(f"a value of type {type(value).__name__}")


def read_plist(data, what):
    try:
        value = plistlib.loads(data)
    except Exception as error:  # plistlib raises several kinds for bad input
        raise ValueError(f"{what} is not a property list: {error}")
    if not isinstance(value, dict):
        raise ValueError(f"{what} is not a dictionary")
    return plain_json(value)


def arm64_slices(data):
    """Every arm64 slice of a universal executable (arm64e too), or the executable itself."""
    magic = struct.unpack_from(">I", data)[0]
    if magic not in (FAT_MAGIC, FAT_MAGIC_64):
        return [data]
    slices = []
    for index in range(struct.unpack_from(">I", data, 4)[0]):
        if magic == FAT_MAGIC:
            cpu, _, offset, size, _ = struct.unpack_from(">5I", data, 8 + index * 20)
        else:
            cpu, _, offset, size, _, _ = struct.unpack_from(">2I2Q2I", data, 8 + index * 32)
        if cpu == CPU_TYPE_ARM64:
            slices.append(data[offset : offset + size])
    if not slices:
        raise ValueError("no arm64 slice in the universal executable")
    return slices


def signature(data):
    if struct.unpack_from("<I", data)[0] != MH_MAGIC_64:
        raise ValueError("not a 64-bit Mach-O")
    offset = 32
    for _ in range(struct.unpack_from("<I", data, 16)[0]):
        command, size = struct.unpack_from("<2I", data, offset)
        if command == LC_CODE_SIGNATURE:
            data_offset, data_size = struct.unpack_from("<2I", data, offset + 8)
            return data[data_offset : data_offset + data_size]
        if size < 8:
            raise ValueError("a load command is cut short")
        offset += size
    return b""


def signed_entitlements(executable):
    """The entitlements of every arm64 slice, which must agree; None when there are none."""
    found = [slice_entitlements(data) for data in arm64_slices(executable)]
    if any(entitlements != found[0] for entitlements in found):
        raise ValueError("the slices of the universal executable carry different entitlements")
    return found[0]


def slice_entitlements(data):
    """The XML entitlements of one slice's signature, or None when it has none."""
    blobs = signature(data)
    if len(blobs) < 12:
        return None
    magic, _, count = struct.unpack_from(">3I", blobs)
    if magic != CSMAGIC_EMBEDDED_SIGNATURE:
        return None
    found = None
    der = False
    for index in range(count):
        _, blob_offset = struct.unpack_from(">2I", blobs, 12 + index * 8)
        blob_magic, blob_length = struct.unpack_from(">2I", blobs, blob_offset)
        der = der or blob_magic == CSMAGIC_EMBEDDED_DER_ENTITLEMENTS
        if blob_magic != CSMAGIC_EMBEDDED_ENTITLEMENTS:
            continue
        if found is not None:
            raise ValueError("the signature holds two entitlements blobs")
        if blob_length < 8 or blob_offset + blob_length > len(blobs):
            raise ValueError("the entitlements blob runs past the signature")
        found = read_plist(blobs[blob_offset + 8 : blob_offset + blob_length], "the signed entitlements")
    # iOS goes by the DER form. Apple's signing writes both; the XML one alone
    # is read here, so one without the other is not taken as "no entitlements".
    if der and found is None:
        raise ValueError("the signature holds its entitlements in DER form only, which is not read here")
    return found


def bundles(archive, names, problems):
    found = []
    for name in sorted(names):
        parts = name.split("/")
        # Payload/<...>/<bundle>/Info.plist, where every folder down to the
        # bundle is the app or a bundle inside it.
        if parts[0] != "Payload" or parts[-1] != "Info.plist" or len(parts) < 3 or not parts[-2].endswith(BUNDLE_SUFFIXES):
            continue
        bundle = "/".join(parts[1:-1])
        try:
            info = plistlib.loads(archive.read(name))
            executable = info.get("CFBundleExecutable")
            if not isinstance(executable, str) or not executable:
                continue
            path = f"Payload/{bundle}/{executable}"
            if path not in names:
                raise ValueError(f"its executable {executable} is missing")
            found.append({
                "path": bundle,
                "bundle_id": info.get("CFBundleIdentifier") if isinstance(info.get("CFBundleIdentifier"), str) else None,
                "entitlements": signed_entitlements(archive.read(path)),
            })
        except Exception as error:  # anything unreadable in one bundle is a problem, not a crash
            problems.append(f"{bundle}: {error}")
    return found


def declared(archive, names):
    found = []
    for name in sorted(names):
        if not name.startswith(DECLARED_FOLDER) or name.endswith("/"):
            continue
        file_name = name[len(DECLARED_FOLDER):]
        entry = {"name": file_name[: -len(DECLARED_SUFFIX)] if file_name.endswith(DECLARED_SUFFIX) else file_name}
        if "/" in file_name or not file_name.endswith(DECLARED_SUFFIX):
            entry["error"] = "not a file named <bundle>.entitlements"
        elif archive.getinfo(name).file_size > DECLARED_MAX_BYTES:
            entry["error"] = f"larger than {DECLARED_MAX_BYTES} bytes"
        else:
            try:
                entry["entitlements"] = read_plist(archive.read(name), "the file")
            except Exception as error:  # the file comes from a build script: anything it does is its error
                entry["error"] = str(error) if isinstance(error, ValueError) else f"cannot be read ({type(error).__name__})"
        found.append(entry)
    return found


def main():
    arguments = sys.argv[1:]
    declared_only = "--declared-only" in arguments
    paths = [argument for argument in arguments if argument != "--declared-only"]
    if len(paths) != 1:
        sys.exit(__doc__)
    problems = []
    with zipfile.ZipFile(paths[0]) as archive:
        names = {info.filename for info in archive.infolist()}
        result = {
            "bundles": [] if declared_only else bundles(archive, names, problems),
            "declared": declared(archive, names),
            "problems": problems,
        }
    json.dump(result, sys.stdout)
    print()


if __name__ == "__main__":
    main()
