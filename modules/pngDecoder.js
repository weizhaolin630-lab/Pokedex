/**
 * Module 11: PNG decoder (pure JavaScript, zero npm dependencies)
 *
 * The local image-recognition tier must be able to read an uploaded PNG
 * without native modules, so this is a minimal but complete decoder built
 * on Node's built-in `zlib`.
 *
 * Supported: colour types 0 (gray), 2 (truecolour), 3 (palette with tRNS),
 * 4 (gray+alpha), 6 (truecolour+alpha); bit depths 1/2/4/8/16; all five
 * scanline filters; non-interlaced images (Adam7 is rejected explicitly).
 *
 * Output is always straight RGBA8 — the shape every downstream consumer
 * (fingerprinting, thumbnailing, previews) expects.
 */

const zlib = require('zlib');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Read the IHDR/chunk structure of a PNG buffer. */
function readChunks(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('not a PNG (bad signature)');
  }
  const chunks = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const length = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + length);
    chunks.push({ type, data });
    off += 12 + length;
    if (type === 'IEND') break;
  }
  return chunks;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Undo the per-scanline filters. Returns the raw (unfiltered) byte rows. */
function unfilter(raw, width, height, bpp, bytesPerLine) {
  const out = Buffer.alloc(bytesPerLine * height);
  let pos = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const line = raw.subarray(pos, pos + bytesPerLine);
    pos += bytesPerLine;

    const cur = out.subarray(y * bytesPerLine, (y + 1) * bytesPerLine);
    const prev = y > 0 ? out.subarray((y - 1) * bytesPerLine, y * bytesPerLine) : null;

    for (let x = 0; x < bytesPerLine; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;          // left
      const b = prev ? prev[x] : 0;                   // up
      const c = prev && x >= bpp ? prev[x - bpp] : 0; // up-left
      const v = line[x];

      switch (filter) {
        case 0: cur[x] = v; break;
        case 1: cur[x] = (v + a) & 0xff; break;
        case 2: cur[x] = (v + b) & 0xff; break;
        case 3: cur[x] = (v + ((a + b) >> 1)) & 0xff; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          cur[x] = (v + pr) & 0xff;
          break;
        }
        default: throw new Error(`unknown PNG filter ${filter}`);
      }
    }
  }
  return out;
}

/** Extract the n-th sample of a packed sub-byte row (bit depths 1/2/4). */
function readPackedSample(row, index, bitDepth) {
  const perByte = 8 / bitDepth;
  const byte = row[Math.floor(index / perByte)];
  const shift = 8 - bitDepth * ((index % perByte) + 1);
  return (byte >> shift) & ((1 << bitDepth) - 1);
}

/**
 * Decode a PNG buffer into { width, height, data: Buffer(RGBA8) }.
 * @param {Buffer} buf
 */
function decodePng(buf) {
  const chunks = readChunks(buf);
  const ihdr = chunks.find((c) => c.type === 'IHDR');
  if (!ihdr) throw new Error('PNG missing IHDR');

  const width = ihdr.data.readUInt32BE(0);
  const height = ihdr.data.readUInt32BE(4);
  const bitDepth = ihdr.data[8];
  const colorType = ihdr.data[9];
  const interlace = ihdr.data[12];

  if (interlace !== 0) throw new Error('interlaced PNG (Adam7) is not supported');
  if (!CHANNELS[colorType]) throw new Error(`unsupported PNG colour type ${colorType}`);

  const palette = chunks.find((c) => c.type === 'PLTE');
  const trns = chunks.find((c) => c.type === 'tRNS');

  const idat = Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data));
  const raw = zlib.inflateSync(idat);

  const channels = CHANNELS[colorType];
  const bitsPerPixel = channels * bitDepth;
  const bytesPerLine = Math.ceil((width * bitsPerPixel) / 8);
  const pixels = unfilter(raw, width, height, Math.max(1, Math.ceil(bitsPerPixel / 8)), bytesPerLine);

  const out = Buffer.alloc(width * height * 4);
  const sampleMax = (1 << bitDepth) - 1;

  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * bytesPerLine, (y + 1) * bytesPerLine);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let r = 0, g = 0, b = 0, a = 255;

      if (bitDepth === 16) {
        // keep the high byte of each 16-bit sample
        const base = x * channels * 2;
        if (colorType === 0 || colorType === 4) {
          r = g = b = row[base];
          if (colorType === 4) a = row[base + 2];
        } else {
          r = row[base]; g = row[base + 2]; b = row[base + 4];
          if (colorType === 6) a = row[base + 6];
        }
      } else if (bitDepth === 8) {
        const base = x * channels;
        switch (colorType) {
          case 0: r = g = b = row[base]; break;
          case 2: r = row[base]; g = row[base + 1]; b = row[base + 2]; break;
          case 3: {
            const idx = row[base];
            if (palette && idx * 3 + 2 < palette.data.length) {
              r = palette.data[idx * 3]; g = palette.data[idx * 3 + 1]; b = palette.data[idx * 3 + 2];
            }
            if (trns && idx < trns.data.length) a = trns.data[idx];
            break;
          }
          case 4: r = g = b = row[base]; a = row[base + 1]; break;
          case 6: r = row[base]; g = row[base + 1]; b = row[base + 2]; a = row[base + 3]; break;
          default: break;
        }
      } else {
        // packed 1/2/4-bit (gray or palette)
        const s = readPackedSample(row, x, bitDepth);
        if (colorType === 3) {
          if (palette && s * 3 + 2 < palette.data.length) {
            r = palette.data[s * 3]; g = palette.data[s * 3 + 1]; b = palette.data[s * 3 + 2];
          }
          if (trns && s < trns.data.length) a = trns.data[s];
        } else {
          r = g = b = Math.round((s / sampleMax) * 255);
        }
      }

      out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
    }
  }

  return { width, height, data: out };
}

module.exports = { decodePng };
