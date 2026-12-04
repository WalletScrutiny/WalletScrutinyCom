#!/usr/bin/env python3
"""Write an IPA whose bundles test where entitlements.py looks for entitlements.

  make_bundles.py <ipa>

- Payload/Wallet.app: the app, signed with entitlements.
- Wallet.app/PlugIns/Widget.appex: an extension, signed with other ones.
- Wallet.app/Watch/Watch.app: a universal executable whose two arm64 slices
  carry different entitlements.
- Wallet.app/Extensions/Der.appex: entitlements in DER form only.
- Wallet.app/Frameworks/Lib.framework: a framework, which is not a bundle
  whose entitlements count.
"""
import plistlib
import struct
import sys
import zipfile

sys.dont_write_bytecode = True  # nothing written next to the fixtures
import make_ipas  # noqa: E402

TEAM = make_ipas.TEAM


def signed(blobs):
    """A thin 64-bit Mach-O whose signature holds these (magic, payload) blobs."""
    header = 12 + 8 * len(blobs)
    index = b""
    body = b""
    for slot, (magic, payload) in enumerate(blobs):
        index += struct.pack(">2I", slot + 1, header + len(body))
        body += struct.pack(">2I", magic, 8 + len(payload)) + payload
    signature = struct.pack(">3I", 0xFADE0CC0, header + len(body), len(blobs)) + index + body
    offset = 32 + 16
    command = struct.pack("<4I", 0x1D, 16, offset, len(signature))
    return struct.pack("<4s7I", b"\xcf\xfa\xed\xfe", 0x0100000C, 0, 2, 1, len(command), 0, 0) + command + signature


def entitlements(values):
    return (0xFADE7171, plistlib.dumps(values))


def universal(slices):
    """A universal executable of arm64 slices."""
    offset = 4096
    headers = b""
    data = b""
    for index, piece in enumerate(slices):
        start = offset + len(data)
        headers += struct.pack(">5I", 0x0100000C, index, start, len(piece), 12)
        data += piece.ljust(4096, b"\0")
    head = struct.pack(">2I", 0xCAFEBABE, len(slices)) + headers
    return head.ljust(offset, b"\0") + data


def info(executable, bundle_id):
    return plistlib.dumps({"CFBundleExecutable": executable, "CFBundleIdentifier": bundle_id})


def main():
    app = {"application-identifier": f"{TEAM}.com.example.wallet", "com.apple.developer.team-identifier": TEAM}
    files = {
        "Payload/Wallet.app/Info.plist": info("Wallet", "com.example.wallet"),
        "Payload/Wallet.app/Wallet": signed([entitlements(app)]),
        "Payload/Wallet.app/PlugIns/Widget.appex/Info.plist": info("Widget", "com.example.wallet.widget"),
        "Payload/Wallet.app/PlugIns/Widget.appex/Widget": signed([entitlements({**app, "application-identifier": f"{TEAM}.com.example.wallet.widget"})]),
        "Payload/Wallet.app/Watch/Watch.app/Info.plist": info("Watch", "com.example.wallet.watch"),
        "Payload/Wallet.app/Watch/Watch.app/Watch": universal([signed([entitlements({"a": True})]), signed([entitlements({"a": False})])]),
        "Payload/Wallet.app/Extensions/Der.appex/Info.plist": info("Der", "com.example.wallet.der"),
        "Payload/Wallet.app/Extensions/Der.appex/Der": signed([(0xFADE7172, b"\x70\x00")]),
        "Payload/Wallet.app/Frameworks/Lib.framework/Info.plist": info("Lib", "com.example.lib"),
        "Payload/Wallet.app/Frameworks/Lib.framework/Lib": signed([entitlements({"framework": True})]),
    }
    with zipfile.ZipFile(sys.argv[1], "w") as archive:
        for name, data in files.items():
            archive.writestr(name, data)


if __name__ == "__main__":
    main()
