#!/usr/bin/env python3
"""Write a pair of small IPAs that stand in for a rebuild and its App Store copy.

  make_ipas.py <folder> [--tamper code|file|named|catalog|thinned|pixels|unreadable|flag|entitlement|no-entitlements] [--version <version>]

rebuilt.ipa holds an unsigned, unencrypted app. store.ipa holds the same app
the way the App Store delivers it: part of the executable is "encrypted"
(replaced by other bytes, with the encryption flag set), and the executable
carries a code signature whose CodeDirectory keeps the SHA-256 of every page
as it was before encryption. The store copy also has the files only a store
copy has (SC_Info/, a signature's CodeResources, two more Info.plist keys).

--tamper code flips one byte of the rebuild inside the encrypted range, which
only the pre-encryption hashes can catch. --tamper file changes another file.
--tamper named gives both apps a file with other contents whose name only
ends like a provisioning profile's. --tamper flag is --tamper code in a
rebuild that also marks its code as encrypted. --tamper catalog gives both
apps an asset catalog with the same images in other bytes, as two builds
make it (make_car.py); --tamper thinned the same, but the store's holds only
some of the images, as the App Store thins a catalog for a device; --tamper
pixels the same, but one image has other pixels in the store copy; --tamper unreadable a catalog in the rebuild that
is no catalog at all.
--tamper entitlement grants the store copy an entitlement the source does not
declare; --tamper no-entitlements leaves the source's entitlements file out of
the rebuild.
--version sets the version both apps claim (1.2.3 unless given).

The store copy's signature also carries entitlements, and the rebuild carries
the source's entitlements file in Entitlements/Demo.app.entitlements, as the
workflow packs it. They match: what the source declares, filled in for team
ABCDE12345, plus the keys Apple's signing adds.
"""
import hashlib
import plistlib
import struct
import sys
import zipfile
from pathlib import Path

sys.dont_write_bytecode = True  # nothing written next to the fixtures
import make_car  # noqa: E402

PAGE = 4096
TEXT_SIZE = 8 * PAGE
CRYPT_OFFSET = 4 * PAGE
CRYPT_SIZE = 3 * PAGE
COMMANDS_ROOM = 1024

LC_SEGMENT_64 = 0x19
LC_CODE_SIGNATURE = 0x1D
LC_ENCRYPTION_INFO_64 = 0x2C


def segment(name, vm_address, vm_size, file_offset, file_size, sections=()):
    body = b"".join(sections)
    size = 72 + len(body)
    return struct.pack("<2I16s4Q4I", LC_SEGMENT_64, size, name, vm_address, vm_size, file_offset, file_size, 5, 5, len(sections), 0) + body


def section(name, segment_name, address, size, file_offset):
    return struct.pack("<16s16s2Q8I", name, segment_name, address, size, file_offset, 0, 0, 0, 0, 0, 0, 0)


def executable(code, linkedit, crypt_id, signature=b""):
    linkedit_offset = TEXT_SIZE
    signature_offset = linkedit_offset + len(linkedit)
    commands = [
        segment(b"__TEXT", 0x100000000, TEXT_SIZE, 0, TEXT_SIZE,
                [section(b"__text", b"__TEXT", 0x100000000 + COMMANDS_ROOM + 32, TEXT_SIZE - COMMANDS_ROOM - 32, COMMANDS_ROOM + 32)]),
        segment(b"__LINKEDIT", 0x100000000 + TEXT_SIZE, PAGE, linkedit_offset, len(linkedit) + len(signature)),
        struct.pack("<6I", LC_ENCRYPTION_INFO_64, 24, CRYPT_OFFSET, CRYPT_SIZE, crypt_id, 0),
    ]
    if signature:
        commands.append(struct.pack("<4I", LC_CODE_SIGNATURE, 16, signature_offset, len(signature)))
    joined = b"".join(commands)
    header = struct.pack("<4s7I", b"\xcf\xfa\xed\xfe", 0x0100000C, 0, 2, len(commands), len(joined), 0, 0)
    head = (header + joined).ljust(COMMANDS_ROOM + 32, b"\0")
    return head + code + linkedit + signature


TEAM = "ABCDE12345"
# The source's entitlements file, as Xcode projects write them.
DECLARED = plistlib.dumps({
    "aps-environment": "development",
    "keychain-access-groups": ["$(AppIdentifierPrefix)info.example.demo"],
    "com.apple.security.app-sandbox": True,
})
# What signing for the App Store makes of it: the variable filled in, the push
# environment set to production, Apple's own keys added and the macOS-only key
# dropped.
SIGNED = {
    "application-identifier": f"{TEAM}.info.example.demo",
    "aps-environment": "production",
    "beta-reports-active": True,
    "com.apple.developer.team-identifier": TEAM,
    "get-task-allow": False,
    "keychain-access-groups": [f"{TEAM}.info.example.demo"],
}


def code_signature(plain, store, limit, entitlements=None):
    """A signature with one SHA-256 CodeDirectory, version 0x20500, and the entitlements when given."""
    pages = range(0, limit, PAGE)
    code_hashes = b"".join(hashlib.sha256(store[page:min(page + PAGE, limit)]).digest() for page in pages)
    plain_hashes = b"".join(hashlib.sha256(plain[page:min(page + PAGE, limit)]).digest() for page in pages)
    identifier = b"info.example.demo\0"
    header_size = 96
    hash_offset = header_size + len(identifier)
    pre_encrypt_offset = hash_offset + len(code_hashes)
    length = pre_encrypt_offset + len(plain_hashes)
    directory = struct.pack(
        ">9I4B", 0xFADE0C02, length, 0x20500, 0, hash_offset, header_size, 0, len(pages), limit, 32, 2, 0, 12)
    directory = directory.ljust(92, b"\0") + struct.pack(">I", pre_encrypt_offset) + identifier + code_hashes + plain_hashes
    assert len(directory) == length
    if entitlements is None:
        return struct.pack(">3I", 0xFADE0CC0, 12 + 8 + length, 1) + struct.pack(">2I", 0, 20) + directory
    xml = plistlib.dumps(entitlements)
    blob = struct.pack(">2I", 0xFADE7171, 8 + len(xml)) + xml
    header = 12 + 2 * 8
    return (struct.pack(">3I", 0xFADE0CC0, header + length + len(blob), 2) + struct.pack(">2I", 0, header)
            + struct.pack(">2I", 5, header + length) + directory + blob)


def app_files(tamper, version="1.2.3"):
    code = bytes((index * 7 + 3) % 251 for index in range(TEXT_SIZE - COMMANDS_ROOM - 32))
    linkedit = bytes(range(64)) * 4
    plain = executable(code, linkedit, 0)

    scrambled = bytearray(plain)
    for index in range(CRYPT_OFFSET, CRYPT_OFFSET + CRYPT_SIZE):
        scrambled[index] ^= 0x5A
    limit = len(plain)
    signed = dict(SIGNED, **({"com.apple.security.application-groups": ["group.info.example.other"]} if tamper == "entitlement" else {}))
    unsigned_store = executable(bytes(scrambled[COMMANDS_ROOM + 32:TEXT_SIZE]), linkedit, 1, b"\0" * 16)
    signature = code_signature(plain, unsigned_store[:limit], limit, signed)
    store = executable(bytes(scrambled[COMMANDS_ROOM + 32:TEXT_SIZE]), linkedit, 1, signature)
    # The signature's own length is in the load commands it hashes: sign again
    # over the final first page.
    signature = code_signature(plain, store[:limit], limit, signed)
    assert len(signature) == len(store) - limit
    store = executable(bytes(scrambled[COMMANDS_ROOM + 32:TEXT_SIZE]), linkedit, 1, signature)

    information = {
        "CFBundleIdentifier": "info.example.demo",
        "CFBundleExecutable": "Demo",
        "CFBundleShortVersionString": version,
        "CFBundleVersion": "45",
        "DTXcodeBuild": "27B52",
        "DTSDKBuild": "24B8118",
        "MinimumOSVersion": "17.0",
    }
    rebuilt = {
        "Demo": plain,
        "Info.plist": plistlib.dumps(information),
        "strings.txt": b"hello\n",
    }
    store_files = {
        "Demo": store,
        "Info.plist": plistlib.dumps({**information, "DTAppStoreToolsBuild": "27B40", "UISupportedDevices": ["iPhone17,1"]}),
        "strings.txt": b"hello\n",
        "SC_Info/Demo.sinf": b"account data",
        "_CodeSignature/CodeResources": b"<plist/>",
    }
    if tamper == "code":
        changed = bytearray(plain)
        changed[CRYPT_OFFSET + 100] ^= 1
        rebuilt["Demo"] = bytes(changed)
    elif tamper == "file":
        rebuilt["strings.txt"] = b"HELLO\n"
    elif tamper == "named":
        rebuilt["main.jsbundle.embedded.mobileprovision"] = b"console.log('as built')\n"
        store_files["main.jsbundle.embedded.mobileprovision"] = b"console.log('as shipped')\n"
    elif tamper in ("catalog", "thinned", "pixels", "unreadable"):
        # Two builds never write a catalog with the same bytes; only what it
        # holds can be compared.
        images = [("logo.png", 2, b"\x01" * 64), ("icon@3x.png", 3, b"\x02" * 36)]
        shipped = {"pixels": images[:1] + [("icon@3x.png", 3, b"\x03" * 36)], "thinned": images[:1]}.get(tamper, images)
        rebuilt["Style.bundle/Assets.car"] = b"no catalog\n" if tamper == "unreadable" else make_car.catalog(images)
        store_files["Style.bundle/Assets.car"] = make_car.catalog(shipped, order=-1, stamp=7)
    elif tamper == "flag":
        changed = bytearray(executable(code, linkedit, 1))
        changed[CRYPT_OFFSET + 100] ^= 1
        rebuilt["Demo"] = bytes(changed)
    elif tamper and tamper not in ("entitlement", "no-entitlements"):
        raise SystemExit(f"unknown --tamper {tamper}")
    # Outside Payload/, where the workflow packs the source's entitlements files.
    outside = {} if tamper == "no-entitlements" else {"Entitlements/Demo.app.entitlements": DECLARED}
    return rebuilt, store_files, outside


def write_ipa(path, files, outside=None):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            entry = zipfile.ZipInfo(f"Payload/Demo.app/{name}", date_time=(2026, 1, 1, 0, 0, 0))
            entry.external_attr = (0o100755 if name == "Demo" else 0o100644) << 16
            archive.writestr(entry, data)
        for name, data in (outside or {}).items():
            entry = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, data)


def main():
    arguments = sys.argv[1:]
    tamper = None
    if "--tamper" in arguments:
        index = arguments.index("--tamper")
        tamper = arguments[index + 1]
        del arguments[index:index + 2]
    version = "1.2.3"
    if "--version" in arguments:
        index = arguments.index("--version")
        version = arguments[index + 1]
        del arguments[index:index + 2]
    if len(arguments) != 1:
        raise SystemExit(__doc__)
    folder = Path(arguments[0])
    folder.mkdir(parents=True, exist_ok=True)
    rebuilt, store, outside = app_files(tamper, version)
    write_ipa(folder / "rebuilt.ipa", rebuilt, outside)
    write_ipa(folder / "store.ipa", store)


if __name__ == "__main__":
    main()
