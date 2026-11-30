/**
 * Module 10: Image Perceiver — offline multimodal recognition
 *
 * Turns raw RGBA pixels into a compact perceptual fingerprint and matches
 * it against a pre-built library of the 493 sprites. This is the tier that
 * keeps image upload working when no vision model (or no API quota) is
 * available — it is fully local, deterministic and dependency-free.
 *
 * Fingerprint channels (all derived from the cropped, normalised subject):
 *   colour  64-bin RGB histogram, alpha-weighted, L2-normalised
 *   aHash   16×16 average hash         (256 bits → 64 hex chars)
 *   dHash   16×16 horizontal gradient hash (256 bits)
 *   edges   4×4 grid of edge energy    (16 floats, L2-normalised)
 *   shape   aspect ratio of the subject's bounding box + fill ratio
 *
 * Matching scans several candidate crops of the query (full frame, centred
 * squares at 80 % / 60 % / 40 %, plus an alpha-trimmed subject) and keeps
 * the best score per library entry, which makes the matcher tolerant of
 * screenshots where the Pokémon occupies only part of the frame.
 */

const NORM = 32;            // normalised working canvas for hashing
const HASH_GRID = 16;       // aHash / dHash grid

// ── Basic pixel helpers ──────────────────────────────────────

/** Box-filter resize with alpha premultiplication (avoids dark halos). */
function resizeRGBA(src, sw, sh, dw, dh) {
  const out = Buffer.alloc(dw * dh * 4);
  const xRatio = sw / dw;
  const yRatio = sh / dh;

  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * yRatio);
    const y1 = Math.min(sh, Math.max(y0 + 1, Math.ceil((y + 1) * yRatio)));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * xRatio);
      const x1 = Math.min(sw, Math.max(x0 + 1, Math.ceil((x + 1) * xRatio)));

      let r = 0, g = 0, b = 0, a = 0, n = 0, aSum = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const o = (sy * sw + sx) * 4;
          const al = src[o + 3];
          r += src[o] * al; g += src[o + 1] * al; b += src[o + 2] * al;
          aSum += al; n++;
        }
      }
      const o = (y * dw + x) * 4;
      if (aSum > 0) {
        out[o] = Math.round(r / aSum);
        out[o + 1] = Math.round(g / aSum);
        out[o + 2] = Math.round(b / aSum);
        out[o + 3] = Math.round(aSum / n);
      } else {
        out[o] = out[o + 1] = out[o + 2] = 255;
        out[o + 3] = 0;
      }
    }
  }
  return out;
}

/** Crop a rectangle out of an RGBA buffer. */
function cropRGBA(src, sw, sh, x0, y0, cw, ch) {
  const out = Buffer.alloc(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const sy = Math.min(sh - 1, Math.max(0, y0 + y));
    for (let x = 0; x < cw; x++) {
      const sx = Math.min(sw - 1, Math.max(0, x0 + x));
      const o = (y * cw + x) * 4;
      const i = (sy * sw + sx) * 4;
      out[o] = src[i]; out[o + 1] = src[i + 1]; out[o + 2] = src[i + 2]; out[o + 3] = src[i + 3];
    }
  }
  return out;
}

/** Bounding box of "interesting" pixels (opaque, or far from the corner colour). */
function subjectBounds(rgba, w, h) {
  // Corner colour = assumed background
  const corners = [
    0, (w - 1) * 4, ((h - 1) * w) * 4, ((h - 1) * w + w - 1) * 4,
  ].map((o) => [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]]);
  const hasAlpha = corners.some((c) => c[3] < 200);

  let minX = w, minY = h, maxX = -1, maxY = -1;
  const isSubject = (o) => {
    const a = rgba[o + 3];
    if (hasAlpha) return a > 32;
    for (const c of corners) {
      if (c[3] < 200) continue;
      const d = Math.abs(rgba[o] - c[0]) + Math.abs(rgba[o + 1] - c[1]) + Math.abs(rgba[o + 2] - c[2]);
      if (d > 60) return true;
    }
    return false;
  };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (!isSubject(o)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return { x: 0, y: 0, w, h, found: false, hasAlpha };
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, found: true, hasAlpha };
}

/** Compose over white and return a grayscale NORM×NORM plane. */
function grayscale(rgba) {
  const gray = new Float64Array(NORM * NORM);
  for (let i = 0; i < NORM * NORM; i++) {
    const o = i * 4;
    const a = rgba[o + 3] / 255;
    const r = rgba[o] * a + 255 * (1 - a);
    const g = rgba[o + 1] * a + 255 * (1 - a);
    const b = rgba[o + 2] * a + 255 * (1 - a);
    gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
  }
  return gray;
}

const toBitsHex = (bits) => {
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) {
    const nibble = (bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | (bits[i + 3] || 0);
    hex += nibble.toString(16);
  }
  return hex;
};

const fromBitsHex = (hex) => {
  const bits = [];
  for (const ch of hex) {
    const v = parseInt(ch, 16);
    bits.push((v >> 3) & 1, (v >> 2) & 1, (v >> 1) & 1, v & 1);
  }
  return bits;
};

// ── Fingerprint ──────────────────────────────────────────────

/**
 * Build a fingerprint from an already-cropped RGBA buffer.
 * @param {Buffer} rgba RGBA8 pixels
 * @param {number} w
 * @param {number} h
 * @param {object} [bounds] pre-computed subject bounds within this buffer
 */
function fingerprintRegion(rgba, w, h, bounds) {
  const norm = resizeRGBA(rgba, w, h, NORM, NORM);

  // ── colour histogram (4×4×4) over the normalised subject ──
  // NOTE: sample the RESIZED plane, never the source buffer — a cropped
  // subject can be smaller than NORM² pixels, and indexing past the end
  // would silently produce NaN bins.
  // Erode the alpha mask by one pixel: on a composited screenshot the
  // anti-aliased outline carries background bleed, which otherwise drags the
  // histogram towards the scene colour.
  const mask = new Uint8Array(NORM * NORM);
  for (let y = 0; y < NORM; y++) {
    for (let x = 0; x < NORM; x++) {
      let min = 255;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= NORM || ny >= NORM) continue;
          const a = norm[(ny * NORM + nx) * 4 + 3];
          if (a < min) min = a;
        }
      }
      mask[y * NORM + x] = min;
    }
  }

  // Two masking modes:
  //   transparent source  → trust the (eroded) alpha channel
  //   fully opaque source → trust the corner colour; pixels close to it are
  //     background, including the transparent holes of the sprite that the
  //     scene shows through.
  const corners = [0, (w - 1) * 4, ((h - 1) * w) * 4, ((h - 1) * w + w - 1) * 4]
    .map((o) => [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]]);
  const opaqueSource = corners.every((c) => c[3] >= 200);
  const bg = opaqueSource
    ? [0, 1, 2].map((k) => corners.reduce((s, c) => s + c[k], 0) / corners.length)
    : null;

  const color = new Float64Array(64);
  let colored = 0;
  for (let i = 0; i < NORM * NORM; i++) {
    const o = i * 4;
    let weight;
    if (bg) {
      const dist = Math.abs(norm[o] - bg[0]) + Math.abs(norm[o + 1] - bg[1]) + Math.abs(norm[o + 2] - bg[2]);
      if (dist <= 60) continue;
      weight = Math.min(1, (dist - 60) / 90);
    } else {
      const alpha = mask[i];
      if (alpha < 32) continue;
      weight = alpha / 255;
    }
    const bin = ((norm[o] >> 6) << 4) | ((norm[o + 1] >> 6) << 2) | (norm[o + 2] >> 6);
    color[bin] += weight;
    colored += weight;
  }
  if (colored > 0) for (let i = 0; i < 64; i++) color[i] /= colored;
  let cNorm = 0;
  for (let i = 0; i < 64; i++) cNorm += color[i] * color[i];
  cNorm = Math.sqrt(cNorm) || 1;
  for (let i = 0; i < 64; i++) color[i] = Number.isFinite(color[i]) ? color[i] / cNorm : 0;

  // ── aHash / dHash on a 17-wide grid (dHash needs one extra column) ──
  const gSrc = grayscale(norm);
  const gw = HASH_GRID + 1;
  const grid = new Float64Array(gw * HASH_GRID);
  for (let y = 0; y < HASH_GRID; y++) {
    for (let x = 0; x < gw; x++) {
      const sx = Math.min(NORM - 1, Math.round((x / (gw - 1)) * (NORM - 1)));
      const sy = Math.min(NORM - 1, Math.round((y / (HASH_GRID - 1)) * (NORM - 1)));
      grid[y * gw + x] = gSrc[sy * NORM + sx];
    }
  }

  const mean = grid.reduce((a, b) => a + b, 0) / grid.length;
  const aBits = [];
  const dBits = [];
  for (let y = 0; y < HASH_GRID; y++) {
    for (let x = 0; x < HASH_GRID; x++) {
      aBits.push(grid[y * gw + x] > mean ? 1 : 0);
      dBits.push(grid[y * gw + x + 1] > grid[y * gw + x] ? 1 : 0);
    }
  }

  // ── edge energy on a 4×4 grid (Sobel-lite: |dx| + |dy|) ──
  const G = 4;
  const edges = new Float64Array(G * G);
  const cell = NORM / G;
  for (let cy = 0; cy < G; cy++) {
    for (let cx = 0; cx < G; cx++) {
      let sum = 0, cnt = 0;
      for (let y = cell * cy + 1; y < cell * (cy + 1) - 1; y++) {
        for (let x = cell * cx + 1; x < cell * (cx + 1) - 1; x++) {
          const i = y * NORM + x;
          const dx = Math.abs(gSrc[i + 1] - gSrc[i - 1]);
          const dy = Math.abs(gSrc[i + NORM] - gSrc[i - NORM]);
          sum += dx + dy; cnt++;
        }
      }
      edges[cy * G + cx] = cnt ? sum / cnt : 0;
    }
  }
  let eNorm = 0;
  for (let i = 0; i < edges.length; i++) eNorm += edges[i] * edges[i];
  eNorm = Math.sqrt(eNorm) || 1;
  for (let i = 0; i < edges.length; i++) edges[i] /= eNorm;

  // ── shape ──
  const bb = bounds || subjectBounds(rgba, w, h);
  const aspect = bb.w / Math.max(1, bb.h);
  const fill = (bb.w * bb.h) / (w * h);

  return {
    color: Array.from(color, (v) => +v.toFixed(4)),
    aHash: toBitsHex(aBits),
    dHash: toBitsHex(dBits),
    edges: Array.from(edges, (v) => +v.toFixed(4)),
    aspect: +aspect.toFixed(3),
    fill: +fill.toFixed(3),
    opaque: bb.hasAlpha === true,
  };
}

/**
 * The canonical fingerprint: crop to the subject's bounding box with NO
 * padding, then hash. The sprite library is built with exactly this call, so
 * query and reference fingerprints share the same framing.
 */
function canonicalFingerprint(rgba, w, h) {
  const bb = subjectBounds(rgba, w, h);
  if (!bb.found) return fingerprintRegion(rgba, w, h, bb);
  const sub = cropRGBA(rgba, w, h, bb.x, bb.y, bb.w, bb.h);
  return fingerprintRegion(sub, bb.w, bb.h, bb);
}

/**
 * Fingerprint a query image in several framings so the matcher tolerates
 * backgrounds, off-centre subjects and tight crops.
 */
function fingerprintAll(rgba, w, h) {
  const variants = [{ label: 'canonical', fp: canonicalFingerprint(rgba, w, h) }];

  const bb = subjectBounds(rgba, w, h);
  variants.push({ label: 'full', fp: fingerprintRegion(rgba, w, h, bb) });

  if (bb.found && (bb.w < w - 2 || bb.h < h - 2)) {
    const pad = Math.round(Math.max(bb.w, bb.h) * 0.08);
    const x0 = Math.max(0, bb.x - pad);
    const y0 = Math.max(0, bb.y - pad);
    const x1 = Math.min(w, bb.x + bb.w + pad);
    const y1 = Math.min(h, bb.y + bb.h + pad);
    const sub = cropRGBA(rgba, w, h, x0, y0, x1 - x0, y1 - y0);
    variants.push({ label: 'trimmed', fp: fingerprintRegion(sub, x1 - x0, y1 - y0) });
  }

  const side = Math.min(w, h);
  for (const ratio of [0.75, 0.5]) {
    const s = Math.round(side * ratio);
    if (s < 16) continue;
    const x0 = Math.round((w - s) / 2);
    const y0 = Math.round((h - s) / 2);
    const sub = cropRGBA(rgba, w, h, x0, y0, s, s);
    variants.push({ label: `center${ratio}`, fp: fingerprintRegion(sub, s, s) });
  }

  // Mirrored variant — sprite sheets and some in-game art are flipped.
  const flipped = mirrorRGBA(rgba, w, h);
  variants.push({ label: 'mirrored', fp: canonicalFingerprint(flipped, w, h) });

  return variants;
}

/** Horizontal mirror. */
function mirrorRGBA(rgba, w, h) {
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * w + (w - 1 - x)) * 4;
      const d = (y * w + x) * 4;
      out[d] = rgba[s]; out[d + 1] = rgba[s + 1];
      out[d + 2] = rgba[s + 2]; out[d + 3] = rgba[s + 3];
    }
  }
  return out;
}

// ── Comparison ───────────────────────────────────────────────

function hammingRatio(a, b) {
  const A = fromBitsHex(a);
  const B = fromBitsHex(b);
  const n = Math.min(A.length, B.length);
  let diff = 0;
  for (let i = 0; i < n; i++) if (A[i] !== B[i]) diff++;
  return 1 - diff / n;
}

/** Compare two fingerprints → { score, breakdown }. */
function compare(fpA, fpB) {
  let colorDot = 0;
  for (let i = 0; i < 64; i++) colorDot += fpA.color[i] * fpB.color[i];

  const aSim = hammingRatio(fpA.aHash, fpB.aHash);
  const dSim = hammingRatio(fpA.dHash, fpB.dHash);

  let eL1 = 0;
  for (let i = 0; i < fpA.edges.length; i++) eL1 += Math.abs(fpA.edges[i] - fpB.edges[i]);
  const eSim = Math.max(0, 1 - eL1 / 2);

  const aspectSim = 1 - Math.min(1, Math.abs(Math.log((fpA.aspect || 1) / (fpB.aspect || 1))) / Math.log(3));
  const fillSim = 1 - Math.min(1, Math.abs(fpA.fill - fpB.fill));
  const shapeSim = 0.65 * aspectSim + 0.35 * fillSim;

  const score =
    0.30 * colorDot +
    0.18 * aSim +
    0.18 * dSim +
    0.18 * eSim +
    0.16 * shapeSim;

  return {
    score: +score.toFixed(4),
    breakdown: {
      color: +colorDot.toFixed(3),
      aHash: +aSim.toFixed(3),
      dHash: +dSim.toFixed(3),
      edges: +eSim.toFixed(3),
      shape: +shapeSim.toFixed(3),
    },
  };
}

/**
 * Match a query fingerprint against the library.
 * @param {Array} queryVariants output of fingerprintAll()
 * @param {Array} library entries { no, name, types, color, fp }
 * @param {number} limit
 */
function matchLibrary(queryVariants, library, limit = 5) {
  const best = new Map();   // no → { entry, score, breakdown, crop }

  for (const { fp, label } of queryVariants) {
    for (const entry of library) {
      const r = compare(fp, entry.fp);
      const prev = best.get(entry.no);
      if (!prev || r.score > prev.score) {
        best.set(entry.no, { entry, score: r.score, breakdown: r.breakdown, crop: label });
      }
    }
  }

  return [...best.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((v) => ({
      no: v.entry.no,
      name: v.entry.name,
      enName: v.entry.enName,
      types: v.entry.types,
      typeNames: v.entry.typeNames,
      color: v.entry.color,
      total: v.entry.total,
      sprite: v.entry.sprite,
      score: v.score,
      breakdown: v.breakdown,
      crop: v.crop,
    }));
}

module.exports = {
  resizeRGBA, cropRGBA, subjectBounds,
  fingerprintRegion, canonicalFingerprint, fingerprintAll,
  compare, matchLibrary,
  NORM,
};
