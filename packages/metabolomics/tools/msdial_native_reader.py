"""读取指定 MS-DIAL 5.5 版本的原生对齐数据。

Schema source: systemsomicslab/MsdialWorkbench, commit
4a9b5cd8f572261bd7ed4ad148cd285f4a63eb6d:
  CommonStandard/MessagePack/LargeListMessagePack.cs
  MsdialCore/DataObj/{AlignmentResultContainer,AlignmentSpotProperty,
                    AlignmentChromPeakFeature}.cs

Only the verified 5/66/53-field LCMS layout is supported. Unknown layouts fail
closed. MS-DIAL's LargeList reserves FIVE bytes for each array header, even
when the MessagePack header itself uses only one or three bytes.
"""

from __future__ import annotations

import struct
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import BinaryIO

import lz4.block
import msgpack
import pandas as pd

SOURCE_REVISION = "4a9b5cd8f572261bd7ed4ad148cd285f4a63eb6d"
MAX_BLOCK_BYTES = 1_200_000_000


def _blocks(path: Path, scratch_dir: Path) -> Iterator[BinaryIO]:
    """Expand one native LZ4 block at a time; spool to disk before decoding rows."""
    with path.open("rb") as source:
        while header := source.read(11):
            if len(header) != 11 or header[0] != 0xC9 or header[5:7] != b"\x63\xd2":
                raise ValueError(f"Unsupported/truncated MS-DIAL LZ4 header: {path.name}")
            compressed_size = struct.unpack(">I", header[1:5])[0] - 5
            raw_size = struct.unpack(">i", header[7:11])[0]
            if not (0 < compressed_size <= MAX_BLOCK_BYTES and 0 < raw_size <= MAX_BLOCK_BYTES):
                raise ValueError(f"Invalid or oversized native block: {path.name}")
            compressed = source.read(compressed_size)
            if len(compressed) != compressed_size:
                raise ValueError(f"Truncated native block: {path.name}")
            try:
                raw = lz4.block.decompress(compressed, uncompressed_size=raw_size)
            except lz4.block.LZ4BlockError as exc:
                raise ValueError(f"Invalid native LZ4 block: {path.name}") from exc
            del compressed
            if len(raw) != raw_size:
                raise ValueError("Native decompressed length differs from header")
            with tempfile.TemporaryFile(dir=scratch_dir) as expanded:
                expanded.write(raw)
                del raw
                expanded.seek(0)
                yield expanded


def _unpacker(stream: BinaryIO) -> msgpack.Unpacker:
    return msgpack.Unpacker(stream, raw=False, strict_map_key=False, max_buffer_size=MAX_BLOCK_BYTES)


def _end(unpacker: msgpack.Unpacker) -> None:
    start = unpacker.tell()
    try:
        unpacker.unpack()
    except msgpack.OutOfData:
        if unpacker.tell() != start:
            raise ValueError("Truncated trailing native record")
        return
    raise ValueError("Unexpected trailing native records")


def rt_minutes(chrom_xs: object) -> float:
    """Require an RT/min ChromXs union; reject drift/RI axes and unknown layouts."""
    if not isinstance(chrom_xs, list) or len(chrom_xs) != 8 or chrom_xs[4] != 0:
        raise ValueError("Only LCMS retention-time alignment is supported")
    rt = chrom_xs[0]
    if not isinstance(rt, list) or len(rt) != 2 or rt[0] != 1:
        raise ValueError("Unsupported retention-time union")
    value = rt[1]
    if not isinstance(value, list) or len(value) != 3 or value[1:] != [0, 0]:
        raise ValueError("Native retention time must be expressed in minutes")
    return float(value[0])


def read_alignment_spots(path: Path, scratch_dir: Path) -> pd.DataFrame:
    """Read ordered alignment identities, without retaining annotation objects."""
    records = []
    block_count = 0
    try:
        for stream in _blocks(path, scratch_dir):
            block_count += 1
            if block_count != 1:
                raise ValueError("Alignment container must contain one block")
            unpacker = _unpacker(stream)
            if unpacker.read_array_header() != 5:
                raise ValueError("Unsupported alignment container schema")
            ionization, _file_id, expected_count = [unpacker.unpack() for _ in range(3)]
            count = unpacker.read_array_header()
            if ionization != 0 or count != expected_count or count == 0:
                raise ValueError("Invalid or unsupported LCMS alignment container")
            for _ in range(count):
                spot = unpacker.unpack()
                if not isinstance(spot, list) or len(spot) != 66:
                    raise ValueError("Unsupported AlignmentSpotProperty schema (expected 66 fields)")
                if type(spot[1]) is not int or spot[1] < 0:
                    raise ValueError("Invalid native Alignment ID")
                if spot[0] != spot[1] or spot[8] is not None or spot[9] is not None:
                    raise ValueError("Only flat LCMS alignment with external peak properties is supported")
                records.append((spot[1], rt_minutes(spot[4]), spot[5]))
            normalized = unpacker.unpack()
            if not isinstance(normalized, bool):
                raise ValueError("Invalid alignment normalization flag")
            _end(unpacker)
    except (msgpack.UnpackException, TypeError, IndexError) as exc:
        raise ValueError(f"Invalid alignment serialization: {path.name}") from exc
    if block_count == 0:
        raise ValueError("Empty alignment container")
    return pd.DataFrame(records, columns=["Alignment ID", "native_rt", "native_mz"])


def iter_peak_groups(path: Path, scratch_dir: Path) -> Iterator[list[list]]:
    """Yield one alignment spot's sample records, across all LargeList blocks."""
    try:
        for stream in _blocks(path, scratch_dir):
            prefix = stream.read(5)
            header_reader = msgpack.Unpacker()
            header_reader.feed(prefix)
            count = header_reader.read_array_header()
            # The unused header bytes are reserved by LargeListMessagePack.
            unpacker = _unpacker(stream)
            for _ in range(count):
                group = unpacker.unpack()
                if not isinstance(group, list) or not group:
                    raise ValueError("Missing aligned sample records")
                if any(not isinstance(peak, list) or len(peak) != 53 for peak in group):
                    raise ValueError("Unsupported AlignmentChromPeakFeature schema (expected 53 fields)")
                yield group
            _end(unpacker)
    except (msgpack.UnpackException, TypeError, IndexError) as exc:
        raise ValueError(f"Invalid peak-property serialization: {path.name}") from exc
