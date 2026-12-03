"""Write small asset catalogs (Assets.car) in the layout Xcode's actool uses.

A catalog is a BOM store: a header, the blocks, a table of where each block
is, and named variables, among them B-trees. A tree's entries sit in leaves
of at most `leaf` entries, chained one to the next, under an index node when
there is more than one, as in a catalog with many renditions. catalog() takes images as
(name, scale, pixels): each becomes a facet and a rendition whose stored
bytes end in the pixels. `order` reverses where the blocks lie, and `stamp`
changes the header's timestamp and UUID, which is how two builds of the same
catalog differ.
"""
import struct

KEY_FORMAT = [7, 12, 15, 17, 1, 2]  # Appearance, Scale, Idiom, Identifier, Element, Part


def bom(blocks, variables):
    """blocks: [bytes]; variables: [(name, block number)]. Block 0 is the null block."""
    body = b""
    where = [(0, 0)]
    for data in blocks[1:]:
        where.append((512 + len(body), len(data)))
        body += data
    index_at = 512 + len(body)
    index = struct.pack(">I", len(where)) + b"".join(struct.pack(">II", at, length) for at, length in where)
    names = struct.pack(">I", len(variables)) + b"".join(struct.pack(">IB", number, len(name)) + name.encode() for name, number in variables)
    head = b"BOMStore" + struct.pack(">6I", 1, len(where), index_at, len(index), index_at + len(index), len(names))
    return head.ljust(512, b"\0") + body + index + names


class Blocks:
    def __init__(self, leaf=64, circle=False):
        self.blocks = [b""]
        self.leaf = leaf
        self.circle = circle
        self.nodes = set()  # the blocks that hold block numbers

    def add(self, data):
        self.blocks.append(data)
        return len(self.blocks) - 1

    def tree(self, entries):
        chunks = [entries[at:at + self.leaf] for at in range(0, len(entries), self.leaf)] or [[]]
        pairs = [[struct.pack(">II", self.add(value), self.add(key)) for key, value in chunk] for chunk in chunks]
        # Leaves are written last to first, each linking to the next.
        leaves = []
        # With circle, the last leaf links to the first, written last of them.
        following = len(self.blocks) + len(pairs) - 1 if self.circle else 0
        for chunk in reversed(pairs):
            following = self.add(struct.pack(">HHII", 1, len(chunk), following, 0) + b"".join(chunk))
            self.nodes.add(following)
            leaves.insert(0, following)
        root = leaves[0]
        if len(leaves) > 1:
            root = self.add(struct.pack(">HHII", 0, len(leaves), 0, 0) + b"".join(struct.pack(">II", leaf, 0) for leaf in leaves))
            self.nodes.add(root)
        tree = self.add(b"tree" + struct.pack(">4IB", 1, root, 4096, len(entries), 0))
        self.nodes.add(tree)
        return tree


def rendition(name, scale, pixels):
    header = b"ISTC" + struct.pack("<5I", 1, 0, 2, 2, scale * 100) + b"BGRA" + struct.pack("<2IHH", 1, 0, 10, 0)
    return header + name.encode().ljust(128, b"\0") + struct.pack("<4I", 0, 1, 0, len(pixels)) + pixels


def catalog(images, order=1, stamp=0, leaf=64, circle=False):
    """circle: the last leaf of each tree links back to its first, which no catalog does."""
    blocks = Blocks(leaf, circle)
    header = b"RATC" + struct.pack("<4I", 975, 17, stamp, len(images))
    header += b"@(#)PROGRAM:CoreUI  PROJECT:CoreUI-975".ljust(128, b"\0") + b"Xcode 27.2 (27B52)".ljust(256, b"\0")
    header += bytes([stamp % 256]) * 16 + struct.pack("<4I", 0, 2, 1, 2)
    meta = b"META" + b"".join(text.ljust(256, b"\0") for text in (b"", b"17.0", b"ios", b"CoreThemeDefinition"))
    facets = []
    renditions = []
    for number, (name, scale, pixels) in enumerate(images, start=1):
        facets.append((name.split("@")[0].encode(), struct.pack("<HHH", 0, 0, 1) + struct.pack("<HH", 17, number)))
        renditions.append((struct.pack(f"<{len(KEY_FORMAT)}H", 0, scale, 0, number, 85, 181), rendition(name, scale, pixels)))
    variables = [
        ("CARHEADER", blocks.add(header)),
        ("EXTENDED_METADATA", blocks.add(meta)),
        ("KEYFORMAT", blocks.add(b"tmfk" + struct.pack("<2I", 0, len(KEY_FORMAT)) + struct.pack(f"<{len(KEY_FORMAT)}I", *KEY_FORMAT))),
        ("APPEARANCEKEYS", blocks.tree([(b"UIAppearanceAny", struct.pack("<H", 0))])),
        ("FACETKEYS", blocks.tree(facets)),
        ("RENDITIONS", blocks.tree(renditions)),
    ]
    if order < 0:
        # The same blocks at other places: renumber them all.
        count = len(blocks.blocks)
        renumber = {old: count - old for old in range(1, count)}
        return bom([b""] + [relink(blocks.blocks[old], renumber) if old in blocks.nodes else blocks.blocks[old] for old in range(count - 1, 0, -1)],
                   [(name, renumber[number]) for name, number in variables])
    return bom(blocks.blocks, variables)


def relink(data, renumber):
    """A tree, index or leaf block with its block numbers changed."""
    new = lambda number: renumber.get(number, 0)
    if data[:4] == b"tree":
        return data[:8] + struct.pack(">I", new(struct.unpack_from(">I", data, 8)[0])) + data[12:]
    leaf, count, forward, backward = struct.unpack_from(">HHII", data)
    pairs = [struct.unpack_from(">II", data, 12 + 8 * i) for i in range(count)]
    return struct.pack(">HHII", leaf, count, new(forward), new(backward)) + b"".join(struct.pack(">II", new(first), new(second)) for first, second in pairs)
