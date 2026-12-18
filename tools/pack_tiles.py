#!/usr/bin/env python3
"""Pack an .mbtiles file into one static file: data/map-vN.bin
layout: 'MRT1' | u32 n | n * (u8 z, u8 pad, u16 pad, u32 x, u32 y, u32 off, u32 len) | gzip tiles...
(offsets are from the start of the file; y is XYZ, not TMS)"""
import sqlite3, struct, sys, gzip
src, out = sys.argv[1], sys.argv[2]
db = sqlite3.connect(src)
rows = db.execute('select zoom_level, tile_column, tile_row, tile_data from tiles order by zoom_level, tile_column, tile_row').fetchall()
n = len(rows)
head = 8 + n * 20
idx, blobs, off = bytearray(), [], head
for z, x, ty, data in rows:
    y = (1 << z) - 1 - ty
    if data[:2] != b'\x1f\x8b':
        data = gzip.compress(data, 9)
    idx += struct.pack('<BBHIIII', z, 0, 0, x, y, off, len(data))
    blobs.append(data)
    off += len(data)
with open(out, 'wb') as f:
    f.write(b'MRT1' + struct.pack('<I', n) + bytes(idx))
    for b in blobs:
        f.write(b)
print('tiles', n, 'bytes', off)
