#!/usr/bin/env python3
"""Watch App Store versions of iOS apps and download the encrypted store copies.

Step 1 (check): ask Apple's public lookup API for each app's current version and
report the ones not downloaded yet. No login needed.

Step 2 (download): fetch the encrypted IPA with ipatool and check that the main
executable's code signature carries the pre-encryption page hashes
(CodeDirectory version 0x20500+ with a preEncryptOffset), which is what lets a
rebuild be compared without decrypting. Each download gets a record.json next to
the IPA with the version, the Xcode build, the hashes and the encryption range.

Usage:
  ios_store_watch.py check    [--apps apps.json] [--state DIR]
  ios_store_watch.py run      [--apps apps.json] [--state DIR]
  ios_store_watch.py download <bundle-id> [--external-version-id ID] [--country CC] [--state DIR]
  ios_store_watch.py inspect  <file.ipa>

ipatool must be logged in first (once, interactively):
  ipatool auth login --email <apple id> --keychain-passphrase <passphrase>
The script runs ipatool non-interactively and passes IPATOOL_KEYCHAIN_PASSPHRASE.
"""
import argparse
import hashlib
import json
import os
import plistlib
import re
import struct
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path

LOOKUP_URL = "https://itunes.apple.com/lookup"

MH_MAGIC_64 = 0xFEEDFACF
FAT_MAGIC = 0xCAFEBABE
FAT_MAGIC_64 = 0xCAFEBABF
CPU_TYPE_ARM64 = 0x0100000C
LC_CODE_SIGNATURE = 0x1D
LC_ENCRYPTION_INFO_64 = 0x2C

CSMAGIC_EMBEDDED_SIGNATURE = 0xFADE0CC0
CSMAGIC_CODEDIRECTORY = 0xFADE0C02
CS_SUPPORTSPREENCRYPT = 0x20500
PRE_ENCRYPT_OFFSET_FIELD = 92
HASH_TYPES = {1: "sha1", 2: "sha256", 3: "sha256-truncated", 4: "sha384"}


# ---------------------------------------------------------------- step 1

def lookup(bundle_id, country):
    query = urllib.parse.urlencode({"bundleId": bundle_id, "country": country, "entity": "software"})
    with urllib.request.urlopen(f"{LOOKUP_URL}?{query}", timeout=30) as response:
        results = json.load(response)["results"]
    for result in results:
        if result.get("bundleId") == bundle_id:
            return {
                "bundle_id": bundle_id,
                "country": country,
                "track_id": result["trackId"],
                "name": result.get("trackName"),
                "seller": result.get("sellerName"),
                "version": result["version"],
                "released": result.get("currentVersionReleaseDate"),
            }
    return None


def load_apps(path):
    apps = json.loads(Path(path).read_text())
    return [{"bundle_id": app["bundle_id"], "country": app.get("country", "us")} for app in apps]


def downloaded_versions(state, bundle_id):
    folder = state / bundle_id
    if not folder.is_dir():
        return set()
    versions = set()
    for record in folder.glob("*/record.json"):
        data = json.loads(record.read_text())
        versions.add(data["version"])
        # The store can list a version in another form than the app's
        # Info.plist ("1.2" and "1.2.0"); without this the same IPA would be
        # downloaded again on every run.
        if data.get("store_version"):
            versions.add(data["store_version"])
    return versions


def check(apps, state):
    """The current store version of each app, and whether a lookup failed."""
    found = []
    failed = False
    for app in apps:
        try:
            current = lookup(app["bundle_id"], app["country"])
        except Exception as error:  # one app's failed lookup must not stop the others
            failed = True
            print(f"{app['bundle_id']}: lookup failed: {error}", file=sys.stderr)
            continue
        if current is None:
            print(f"{app['bundle_id']}: not in the {app['country']} storefront", file=sys.stderr)
            continue
        current["new"] = current["version"] not in downloaded_versions(state, app["bundle_id"])
        found.append(current)
    return found, failed


# ---------------------------------------------------------------- step 2

def ipatool(*arguments):
    command = [os.environ.get("IPATOOL", "ipatool"), *arguments, "--non-interactive", "--format", "json"]
    passphrase = os.environ.get("IPATOOL_KEYCHAIN_PASSPHRASE")
    if passphrase:
        command += ["--keychain-passphrase", passphrase]
    completed = subprocess.run(command, capture_output=True, text=True)
    if completed.returncode != 0:
        detail = (completed.stdout + completed.stderr).strip()
        raise RuntimeError(f"ipatool {arguments[0]} failed: {detail}")
    return completed.stdout


def download(bundle_id, state, external_version_id=None, country="us"):
    store = lookup(bundle_id, country)
    if store is None:
        raise RuntimeError(f"{bundle_id} is not in the {country} storefront")
    folder = state / bundle_id / ".incoming"
    folder.mkdir(parents=True, exist_ok=True)
    ipa = folder / "app.ipa"
    ipa.unlink(missing_ok=True)
    arguments = ["download", "-i", str(store["track_id"]), "--purchase", "-o", str(ipa)]
    if external_version_id:
        arguments += ["--external-version-id", external_version_id]
    ipatool(*arguments)

    record = inspect_ipa(ipa)
    record.update(
        track_id=store["track_id"],
        country=country,
        external_version_id=external_version_id,
        store_version=None if external_version_id else store["version"],
        downloaded=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    )
    if record["bundle_id"] != bundle_id:
        raise RuntimeError(f"asked for {bundle_id}, ipatool delivered {record['bundle_id']}; left in {ipa}")
    # The version names a folder, and it comes from the app's own Info.plist.
    if not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z._-]*", record["version"] or "") or ".." in record["version"]:
        raise RuntimeError(f"{bundle_id}: the download has an unusable version {record['version']!r}; left in {ipa}")
    if not external_version_id and record["version"] != store["version"]:
        print(f"{bundle_id}: the store lists {store['version']}, the download is {record['version']}", file=sys.stderr)
    final = state / bundle_id / record["version"]
    if final.exists():
        raise RuntimeError(f"{final} already exists; remove it to download {record['version']} again")
    final.mkdir(parents=True)
    ipa.rename(final / f"{bundle_id}-{record['version']}.ipa")
    (final / "record.json").write_text(json.dumps(record, indent=2) + "\n")
    folder.rmdir()
    return record


# ---------------------------------------------------------------- inspection

def sha256(data):
    return hashlib.sha256(data).hexdigest()


def inspect_ipa(path):
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        apps = sorted({name.split("/")[1] for name in names if name.startswith("Payload/") and name.split("/")[1].endswith(".app")})
        if len(apps) != 1:
            raise RuntimeError(f"expected one app in Payload/, found {apps}")
        app = f"Payload/{apps[0]}"
        info = plistlib.loads(archive.read(f"{app}/Info.plist"))
        executable = archive.read(f"{app}/{info['CFBundleExecutable']}")
    record = {
        "bundle_id": info.get("CFBundleIdentifier"),
        "version": info.get("CFBundleShortVersionString"),
        "build": info.get("CFBundleVersion"),
        "xcode_build": info.get("DTXcodeBuild"),
        "sdk_build": info.get("DTSDKBuild"),
        "minimum_os": info.get("MinimumOSVersion"),
        "ipa_sha256": sha256(Path(path).read_bytes()),
        "executable": info["CFBundleExecutable"],
        "executable_sha256": sha256(executable),
    }
    record.update(inspect_executable(executable))
    return record


def thin_arm64(data):
    magic = struct.unpack_from(">I", data)[0]
    if magic not in (FAT_MAGIC, FAT_MAGIC_64):
        return data
    count = struct.unpack_from(">I", data, 4)[0]
    for index in range(count):
        if magic == FAT_MAGIC:
            cpu, _, offset, size, _ = struct.unpack_from(">5I", data, 8 + index * 20)
        else:
            cpu, _, offset, size, _, _ = struct.unpack_from(">2I2Q2I", data, 8 + index * 32)
        if cpu == CPU_TYPE_ARM64:
            return data[offset : offset + size]
    raise RuntimeError("no arm64 slice in the universal executable")


def inspect_executable(data):
    data = thin_arm64(data)
    if struct.unpack_from("<I", data)[0] != MH_MAGIC_64:
        raise RuntimeError("the executable is not a 64-bit Mach-O")
    command_count = struct.unpack_from("<I", data, 16)[0]
    offset = 32
    encryption = signature = None
    for _ in range(command_count):
        command, size = struct.unpack_from("<2I", data, offset)
        if command == LC_ENCRYPTION_INFO_64:
            crypt_offset, crypt_size, crypt_id = struct.unpack_from("<3I", data, offset + 8)
            encryption = {"offset": crypt_offset, "size": crypt_size, "id": crypt_id}
        elif command == LC_CODE_SIGNATURE:
            data_offset, data_size = struct.unpack_from("<2I", data, offset + 8)
            signature = data[data_offset : data_offset + data_size]
        offset += size
    directories = code_directories(signature or b"")
    return {
        "encrypted": bool(encryption and encryption["id"]),
        "encryption": encryption,
        "code_directories": directories,
        "pre_encryption_hashes": any(directory["pre_encrypt_offset"] for directory in directories),
    }


def code_directories(signature):
    if len(signature) < 12:
        return []
    magic, _, count = struct.unpack_from(">3I", signature)
    if magic != CSMAGIC_EMBEDDED_SIGNATURE:
        return []
    found = []
    for index in range(count):
        slot, blob_offset = struct.unpack_from(">2I", signature, 12 + index * 8)
        blob_magic, blob_length = struct.unpack_from(">2I", signature, blob_offset)
        if blob_magic != CSMAGIC_CODEDIRECTORY:
            continue
        directory = signature[blob_offset : blob_offset + blob_length]
        (_, _, version, _, hash_offset, _, special_slots, code_slots, code_limit,
         hash_size, hash_type, _, page_shift) = struct.unpack_from(">9I4B", directory)
        pre_encrypt = 0
        if version >= CS_SUPPORTSPREENCRYPT and len(directory) >= PRE_ENCRYPT_OFFSET_FIELD + 4:
            pre_encrypt = struct.unpack_from(">I", directory, PRE_ENCRYPT_OFFSET_FIELD)[0]
        if pre_encrypt and pre_encrypt + code_slots * hash_size > len(directory):
            raise RuntimeError("the pre-encryption hashes run past the code directory")
        found.append({
            "slot": slot,
            "version": f"0x{version:x}",
            "hash_type": HASH_TYPES.get(hash_type, hash_type),
            "page_size": 1 << page_shift if page_shift else 0,
            "code_pages": code_slots,
            "code_limit": code_limit,
            "pre_encrypt_offset": pre_encrypt,
            "directory_sha256": sha256(directory),
        })
    return found


# ---------------------------------------------------------------- main

def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["check", "run", "download", "inspect"])
    parser.add_argument("target", nargs="?", help="bundle id for download, IPA path for inspect")
    parser.add_argument("--apps", default=Path(__file__).with_name("apps.json"))
    parser.add_argument("--state", default=os.environ.get("IOS_STORE_STATE", "store-copies"))
    parser.add_argument("--country", default="us")
    parser.add_argument("--external-version-id")
    arguments = parser.parse_args()
    state = Path(arguments.state)

    try:
        if arguments.command == "inspect":
            print(json.dumps(inspect_ipa(arguments.target), indent=2))
        elif arguments.command == "download":
            if not arguments.target:
                parser.error("download needs a bundle id")
            print(json.dumps(download(arguments.target, state, arguments.external_version_id, arguments.country), indent=2))
        else:
            found, failed = check(load_apps(arguments.apps), state)
            if arguments.command == "check":
                print(json.dumps(found, indent=2))
                return 1 if failed else 0
            for app in (app for app in found if app["new"]):
                try:
                    record = download(app["bundle_id"], state, country=app["country"])
                    note = "" if record["pre_encryption_hashes"] else "  NO PRE-ENCRYPTION HASHES"
                    print(f"{app['bundle_id']} {record['version']}: downloaded, Xcode {record['xcode_build']}{note}")
                except Exception as error:  # a broken download must not stop the other apps
                    failed = True
                    print(f"{app['bundle_id']} {app['version']}: {error}", file=sys.stderr)
            return 1 if failed else 0
    except RuntimeError as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
