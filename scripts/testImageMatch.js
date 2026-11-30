#!/usr/bin/env node
/**
 * testImageMatch.js — accuracy harness for the offline image matcher
 *
 * Builds synthetic queries from the cached sprites so the matcher can be
 * measured without hand-labelled photos:
 *   raw        — the sprite as-is
 *   scaled     — resampled to 40×40 (different resolution)
 *   screenshot — sprite composited onto a 200×150 coloured scene, off-centre
 *               and smaller (mimics a battle screenshot)
 *   noised     — blur + per-pixel noise, centre-cropped to 80 %
 *   flipped    — horizontally mirrored (sprite sheets often mirror)
 *
 * Reports top-1 / top-3 / top-5 accuracy per scenario.
 *
 * Usage: node scripts/testImageMatch.js [sampleSize]
 */

const fs = require('fs');
const path = require('path');
const { decodePng } = require('../modules/pngDecoder');
const {
  resizeRGBA, cropRGBA, subjectBounds, fingerprintRegion, fingerprintAll, matchLibrary,
} = require('../modules/imagePerceiver');

const ROOT = path.join(__dirname, '..');
const CACHE_DIR = path.join(ROOT, 'data', 'raw', 'sprites');
const LIB = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'pokemon', 'image_fingerprints.json'), 'utf8'));

const SAMPLE = +(process.argv[2] || 80);

// ── scene helpers ────────────────────────────────────────────
function blank(w, h, rgb) {
  const buf = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = rgb[0]; buf[i * 4 + 1] = rgb[1]; buf[i * 4 + 2] = rgb[2]; buf[i * 4 + 3] = 255;
  }
  return buf;
}

function blit(dst, dw, dh, src, sw, sh, ox, oy) {
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const si = (y * sw + x) * 4;
      const a = src[si + 3] / 255;
      if (a === 0) continue;
      const dx = ox + x, dy = oy + y;
      if (dx < 0 || dy < 0 || dx >= dw || dy >= dh) continue;
      const di = (dy * dw + dx) * 4;
      dst[di] = Math.round(src[si] * a + dst[di] * (1 - a));
      dst[di + 1] = Math.round(src[si + 1] * a + dst[di + 1] * (1 - a));
      dst[di + 2] = Math.round(src[si + 2] * a + dst[di + 2] * (1 - a));
      dst[di + 3] = 255;
    }
  }
  return dst;
}

function noiseBlur(rgba, w, h, strength = 18) {
  const out = Buffer.from(rgba);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      // 3×3 box blur on the subject only
      if (rgba[o + 3] < 32) continue;
      for (let c = 0; c < 3; c++) {
        let sum = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            sum += rgba[(ny * w + nx) * 4 + c]; n++;
          }
        }
        out[o + c] = Math.max(0, Math.min(255, Math.round(sum / n) + (Math.random() * 2 - 1) * strength));
      }
    }
  }
  return out;
}

function mirror(rgba, w, h) {
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * w + (w - 1 - x)) * 4;
      const d = (y * w + x) * 4;
      out[d] = rgba[s]; out[d + 1] = rgba[s + 1]; out[d + 2] = rgba[s + 2]; out[d + 3] = rgba[s + 3];
    }
  }
  return out;
}

/** Centre-crop to `ratio` of the smaller side. */
function centerCrop(rgba, w, h, ratio) {
  const s = Math.round(Math.min(w, h) * ratio);
  return cropRGBA(rgba, w, h, Math.round((w - s) / 2), Math.round((h - s) / 2), s, s);
}

// ── scenarios ────────────────────────────────────────────────
const SCENARIOS = {
  raw: (img) => ({ data: img.data, w: img.width, h: img.height }),
  scaled40: (img) => ({
    data: resizeRGBA(img.data, img.width, img.height, 40, 40), w: 40, h: 40,
  }),
  screenshot: (img) => {
    const W = 200, H = 150;
    const scene = blank(W, H, [140, 118, 96]);
    const tw = 70, th = 70;
    const s = resizeRGBA(img.data, img.width, img.height, tw, th);
    blit(scene, W, H, s, tw, th, 105, 55);          // off-centre, small
    return { data: scene, w: W, h: H };
  },
  noised: (img) => {
    const s = resizeRGBA(img.data, img.width, img.height, 64, 64);
    return { data: noiseBlur(s, 64, 64, 20), w: 64, h: 64 };
  },
  cropped80: (img) => {
    const d = centerCrop(img.data, img.width, img.height, 0.8);
    const n = Math.round(img.width * 0.8);
    return { data: d, w: n, h: n };
  },
  tinyInScene: (img) => {
    const W = 300, H = 200;
    const scene = blank(W, H, [58, 92, 66]);
    const tw = 44, th = 44;
    const s = resizeRGBA(img.data, img.width, img.height, tw, th);
    blit(scene, W, H, s, tw, th, 210, 30);
    return { data: scene, w: W, h: H };
  },
  quantized: (img) => {
    // simulate heavy JPEG quantisation (4 levels per channel)
    const s = resizeRGBA(img.data, img.width, img.height, 72, 72);
    const out = Buffer.from(s);
    for (let i = 0; i < 72 * 72; i++) {
      const o = i * 4;
      for (let c = 0; c < 3; c++) out[o + c] = Math.round(out[o + c] / 64) * 64;
    }
    return { data: out, w: 72, h: 72 };
  },
  flipped: (img) => ({ data: mirror(img.data, img.width, img.height), w: img.width, h: img.height }),
};

function main() {
  const files = fs.readdirSync(CACHE_DIR).filter((f) => f.endsWith('.png'))
    .map((f) => ({ id: +f.replace('.png', ''), file: path.join(CACHE_DIR, f) }))
    .filter((f) => f.id >= 1 && f.id <= 493)
    .sort((a, b) => a.id - b.id);

  // deterministic sample across the whole dex
  const step = Math.max(1, Math.floor(files.length / SAMPLE));
  const sample = [];
  for (let i = 0; i < files.length && sample.length < SAMPLE; i += step) sample.push(files[i]);

  console.log(`library: ${LIB.entries.length} entries · sample: ${sample.length} queries\n`);
  console.log(`${'scenario'.padEnd(13)}${'top1'.padEnd(9)}${'top3'.padEnd(9)}${'top5'.padEnd(9)}${'avg score'.padEnd(11)}ms/query`);
  console.log('─'.repeat(62));

  const failures = {};

  for (const [name, make] of Object.entries(SCENARIOS)) {
    let t1 = 0, t3 = 0, t5 = 0, sum = 0;
    const miss = [];
    const t0 = Date.now();

    for (const { id, file } of sample) {
      const img = decodePng(fs.readFileSync(file));
      const q = make(img);
      const variants = fingerprintAll(q.data, q.w, q.h);
      const res = matchLibrary(variants, LIB.entries, 5);
      const truth = String(id).padStart(3, '0');
      const rank = res.findIndex((r) => r.no === truth);
      if (rank === 0) t1++;
      if (rank >= 0 && rank < 3) t3++;
      if (rank >= 0) t5++;
      sum += res[0]?.score || 0;
      if (rank !== 0) miss.push(`${truth}→${res[0]?.no || '??'}(${res[0]?.score})`);
    }

    const n = sample.length;
    const ms = ((Date.now() - t0) / n).toFixed(0);
    console.log(
      `${name.padEnd(13)}${((t1 / n) * 100).toFixed(1).padStart(6)}%  ` +
      `${((t3 / n) * 100).toFixed(1).padStart(6)}%  ` +
      `${((t5 / n) * 100).toFixed(1).padStart(6)}%  ` +
      `${(sum / n).toFixed(3).padStart(8)}   ${ms}`
    );
    failures[name] = miss;
  }

  console.log('\n── top-1 misses (raw & screenshot) ──');
  for (const name of ['raw', 'screenshot']) {
    const list = failures[name] || [];
    console.log(`${name}: ${list.length === 0 ? 'none' : list.slice(0, 12).join(', ')}`);
  }
}

main();
