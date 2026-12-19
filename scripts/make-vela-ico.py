import math
import os
import struct
import sys
import zlib


def make_png(size: int) -> bytes:
    pixels = bytearray(size * size * 4)
    r_corner = size * 0.24
    for y in range(size):
        for x in range(size):
            cx = max(r_corner - x, 0.0, x - (size - 1 - r_corner))
            cy = max(r_corner - y, 0.0, y - (size - 1 - r_corner))
            dist = math.hypot(cx, cy) - r_corner
            alpha = max(0.0, min(1.0, 0.5 - dist))
            if alpha <= 0:
                continue
            t = (x * 0.4 + y * 0.6) / size
            bg_r, bg_g, bg_b = int(28 - 19 * t), int(31 - 21 * t), int(39 - 25 * t)
            nx, ny = x / size, y / size
            in_main = False
            if 0.14 <= ny <= 0.72:
                u = (ny - 0.14) / 0.58
                if (0.50 - 0.07 * (u ** 1.4)) <= nx <= (0.52 + 0.28 * math.sin(u * math.pi * 0.62)):
                    in_main = True
            in_sub = False
            if 0.28 <= ny <= 0.72:
                u = (ny - 0.28) / 0.44
                if (0.43 - 0.22 * (u ** 0.85)) <= nx <= (0.43 - 0.02 * u):
                    in_sub = True
            arc_y = 0.81 - 0.03 * math.sin(((nx - 0.18) / 0.64) * math.pi) if 0.18 <= nx <= 0.82 else -1
            in_arc = (0.18 <= nx <= 0.82) and abs(ny - arc_y) <= 0.026

            r, g, b = bg_r, bg_g, bg_b
            if in_main or in_arc:
                s = nx * 0.35 + ny * 0.65
                r, g, b = int(252 - 78 * s), int(254 - 72 * s), int(255 - 62 * s)
            elif in_sub:
                s = nx * 0.35 + ny * 0.65
                r, g, b = int(195 - 65 * s), int(202 - 60 * s), int(214 - 55 * s)
            idx = (y * size + x) * 4
            pixels[idx:idx + 4] = bytes((r, g, b, int(alpha * 255)))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + bytes(pixels[y * size * 4:(y + 1) * size * 4]) for y in range(size))
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


def main():
    out_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join("assets", "vela.ico")
    parent = os.path.dirname(os.path.abspath(out_path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    sizes = [256, 64, 48, 32, 16]
    pngs = [make_png(s) for s in sizes]
    header = struct.pack("<HHH", 0, 1, len(sizes))
    offset = 6 + 16 * len(sizes)
    entries = b""
    for s, data in zip(sizes, pngs):
        w = 0 if s == 256 else s
        entries += struct.pack("<BBBBHHII", w, w, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    with open(out_path, "wb") as f:
        f.write(header + entries + b"".join(pngs))
    print(f"OK {out_path} ({offset} bytes)")


if __name__ == "__main__":
    main()
