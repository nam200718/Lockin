import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZES = [16, 32, 48, 128];
const OUT_DIR = path.resolve(import.meta.dirname, '..', 'icons');

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  const combined = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function blendPixel(buf, size, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= size || y >= size || a <= 0) return;
  const idx = (y * size + x) * 4;
  const alpha = a / 255;
  const inv = 1 - alpha;
  buf[idx] = Math.round(r * alpha + buf[idx] * inv);
  buf[idx + 1] = Math.round(g * alpha + buf[idx + 1] * inv);
  buf[idx + 2] = Math.round(b * alpha + buf[idx + 2] * inv);
  buf[idx + 3] = Math.min(255, Math.round(a + buf[idx + 3] * inv));
}

function drawIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const r = size * 0.45;
  const corner = size * 0.24;

  // Rounded-square dark slate/indigo gradient badge + shield + emerald focus ring
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Rounded box SDF
      const dx = Math.abs(x - cx) - (r - corner);
      const dy = Math.abs(y - cy) - (r - corner);
      const qx = Math.max(dx, 0);
      const qy = Math.max(dy, 0);
      const dist = Math.hypot(qx, qy) + Math.min(Math.max(dx, dy), 0) - corner;

      if (dist <= 0.8) {
        const edgeAlpha = dist <= 0 ? 255 : Math.max(0, Math.round((0.8 - dist) * 255));
        const t = (x + y) / (2 * size);
        // Deep indigo (#312e81 -> #4f46e5)
        const bgR = Math.round(30 + t * 49);
        const bgG = Math.round(27 + t * 43);
        const bgB = Math.round(75 + t * 154);
        blendPixel(buf, size, x, y, bgR, bgG, bgB, edgeAlpha);
      }

      // Shield silhouette inside badge
      const nx = (x - cx) / (size * 0.30);
      const ny = (y - cy) / (size * 0.33);
      let insideShield = false;
      if (ny >= -0.88 && ny <= 0.95) {
        let halfW;
        if (ny < 0.05) {
          halfW = 0.86;
        } else {
          const p = (ny - 0.05) / 0.90;
          halfW = 0.86 * (1 - p * p * 0.92);
        }
        if (Math.abs(nx) <= halfW) {
          insideShield = true;
        }
      }

      if (insideShield) {
        blendPixel(buf, size, x, y, 248, 250, 252, 240);
      }

      // Inner emerald focus dot/check circle
      const dCenter = Math.hypot(x - cx, y - (cy - size * 0.02));
      const dotRadius = size * 0.14;
      if (dCenter <= dotRadius + 0.6) {
        const dotAlpha = dCenter <= dotRadius ? 255 : Math.max(0, Math.round((dotRadius + 0.6 - dCenter) * 255));
        blendPixel(buf, size, x, y, 16, 185, 129, dotAlpha);
      }
    }
  }

  return encodePng(size, size, buf);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = drawIcon(size);
  const outPath = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
}
