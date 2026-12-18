// Rasterize the MobileSci brand mark from macos/MobileSci.png into a
// transparent-corner RGBA PNG (for macOS .iconset / Linux AppImage) or a
// multi-size Windows .ico (16, 24, 32, 48, 64, 128, 256).
//
// Pure Node (no external image dependencies).
//
// Usage:
//   node scripts/generate-icon.mjs <out.png> [size]   (default size 1024)
//   node scripts/generate-icon.mjs --ico <out.ico>
// Requires Node >= 22.2 (uses the built-in zlib.crc32).

import zlib from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SOURCE_PNG = fileURLToPath(new URL('../macos/MobileSci.png', import.meta.url));
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

function decodeRgbaPng(buf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(sig)) {
    throw new Error('Source icon is not a valid PNG');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) {
        throw new Error(`Expected 8-bit non-interlaced RGBA PNG, got bitDepth=${data[8]} colorType=${data[9]}`);
      }
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const inflated = zlib.inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = width * bpp;
  const rgba = Buffer.alloc(width * height * bpp);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  let inOff = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[inOff++];
    const rowOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const raw = inflated[inOff++];
      const left = x >= bpp ? rgba[rowOff + x - bpp] : 0;
      const up = y > 0 ? rgba[prevOff + x] : 0;
      const upLeft = y > 0 && x >= bpp ? rgba[prevOff + x - bpp] : 0;
      let val;
      if (filter === 0) val = raw;
      else if (filter === 1) val = raw + left;
      else if (filter === 2) val = raw + up;
      else if (filter === 3) val = raw + ((left + up) >> 1);
      else if (filter === 4) val = raw + paeth(left, up, upLeft);
      else throw new Error(`Unsupported PNG filter ${filter}`);
      rgba[rowOff + x] = val & 0xff;
    }
  }
  return { width, height, rgba };
}

function downsampleRgba(src, dstSize) {
  if (src.width === dstSize && src.height === dstSize) {
    return src.rgba;
  }
  const out = Buffer.alloc(dstSize * dstSize * 4);
  const scaleX = src.width / dstSize;
  const scaleY = src.height / dstSize;
  for (let dy = 0; dy < dstSize; dy++) {
    const sy0 = dy * scaleY;
    const sy1 = (dy + 1) * scaleY;
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(src.height - 1, Math.floor(sy1 - 1e-9));
    for (let dx = 0; dx < dstSize; dx++) {
      const sx0 = dx * scaleX;
      const sx1 = (dx + 1) * scaleX;
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(src.width - 1, Math.floor(sx1 - 1e-9));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let weightSum = 0;
      for (let sy = iy0; sy <= iy1; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        for (let sx = ix0; sx <= ix1; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          const w = wx * wy;
          const idx = (sy * src.width + sx) * 4;
          const alpha = src.rgba[idx + 3] / 255;
          r += src.rgba[idx] * alpha * w;
          g += src.rgba[idx + 1] * alpha * w;
          b += src.rgba[idx + 2] * alpha * w;
          a += alpha * w;
          weightSum += w;
        }
      }
      const outIdx = (dy * dstSize + dx) * 4;
      if (a > 1e-6 && weightSum > 0) {
        const outAlpha = a / weightSum;
        out[outIdx] = Math.min(255, Math.round(r / a));
        out[outIdx + 1] = Math.min(255, Math.round(g / a));
        out[outIdx + 2] = Math.min(255, Math.round(b / a));
        out[outIdx + 3] = Math.min(255, Math.round(outAlpha * 255));
      }
    }
  }
  return out;
}

function encodeRgbaPng(width, height, rgba) {
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    const dst = y * (width * 4 + 1);
    raw[dst] = 0;
    rgba.copy(raw, dst + 1, y * width * 4, (y + 1) * width * 4);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(frames.length, 4);
  const dir = Buffer.alloc(frames.length * 16);
  let offset = header.length + dir.length;
  for (let i = 0; i < frames.length; i++) {
    const { size, png } = frames[i];
    const entry = i * 16;
    dir[entry] = size === 256 ? 0 : size;
    dir[entry + 1] = size === 256 ? 0 : size;
    dir[entry + 2] = 0; // palette colors
    dir[entry + 3] = 0; // reserved
    dir.writeUInt16LE(1, entry + 4); // planes
    dir.writeUInt16LE(32, entry + 6); // bpp
    dir.writeUInt32LE(png.length, entry + 8);
    dir.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  }
  return Buffer.concat([header, dir, ...frames.map((f) => f.png)]);
}

const args = process.argv.slice(2);
if (args[0] === '--ico') {
  const out = args[1];
  if (!out) {
    console.error('usage: node scripts/generate-icon.mjs --ico <out.ico>');
    process.exit(1);
  }
  const src = decodeRgbaPng(readFileSync(SOURCE_PNG));
  const frames = ICO_SIZES.map((size) => ({
    size,
    png: encodeRgbaPng(size, size, downsampleRgba(src, size)),
  }));
  const ico = encodeIco(frames);
  writeFileSync(out, ico);
  console.log(`wrote ${out} (${ICO_SIZES.join(', ')}, ${ico.length} bytes)`);
} else {
  const out = args[0];
  if (!out) {
    console.error('usage: node scripts/generate-icon.mjs <out.png> [size]');
    process.exit(1);
  }
  const size = Number(args[1] ?? 1024);
  if (!Number.isInteger(size) || size <= 0) {
    console.error(`invalid size: ${args[1]}`);
    process.exit(1);
  }
  const src = decodeRgbaPng(readFileSync(SOURCE_PNG));
  const png =
    src.width === size && src.height === size
      ? readFileSync(SOURCE_PNG)
      : encodeRgbaPng(size, size, downsampleRgba(src, size));
  writeFileSync(out, png);
  console.log(`wrote ${out} (${size}x${size}, ${png.length} bytes)`);
}
