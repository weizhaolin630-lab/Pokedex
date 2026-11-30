#!/usr/bin/env node
/**
 * fetchSprites.js — build the offline image-recognition fingerprint library
 *
 * Downloads the default sprite of every Pokémon in #001–#493 from the
 * PokeAPI sprites repository, decodes it with the pure-JS PNG decoder and
 * stores a compact perceptual fingerprint per species.
 *
 * Output: data/pokemon/image_fingerprints.json
 *   { _meta, entries: [{ no, name, enName, types, typeNames, color, total,
 *                        sprite, fp: { color, aHash, dHash, edges, aspect, fill } }] }
 *
 * Resumable: already-fetched sprites are cached under data/raw/sprites/.
 *
 * Usage: node scripts/fetchSprites.js [fromId] [toId]
 */

const fs = require('fs');
const path = require('path');
const { decodePng } = require('../modules/pngDecoder');
const perceiver = require('../modules/imagePerceiver');

const ROOT = path.join(__dirname, '..');
const CACHE_DIR = path.join(ROOT, 'data', 'raw', 'sprites');
const OUT = path.join(ROOT, 'data', 'pokemon', 'image_fingerprints.json');
const INDEX = path.join(ROOT, 'data', 'pokemon', 'index.json');

const FROM = +(process.argv[2] || 1);
const TO = +(process.argv[3] || 493);
const CONCURRENCY = 12;
const SPRITE = (id) => `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/${id}.png`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchSprite(id, attempt = 1) {
  const file = path.join(CACHE_DIR, `${id}.png`);
  if (fs.existsSync(file) && fs.statSync(file).size > 0) return fs.readFileSync(file);
  try {
    const res = await fetch(SPRITE(id), { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('empty body');
    fs.writeFileSync(file, buf);
    return buf;
  } catch (err) {
    if (attempt < 3) { await sleep(500 * attempt); return fetchSprite(id, attempt + 1); }
    throw err;
  }
}

async function main() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  const index = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
  const byNo = new Map(index.map((p) => [p.no, p]));

  const ids = [];
  for (let id = FROM; id <= TO; id++) ids.push(id);

  const entries = [];
  const failures = [];
  let done = 0;

  const queue = ids.slice();
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) {
      const id = queue.shift();
      const rec = byNo.get(String(id).padStart(3, '0'));
      try {
        const buf = await fetchSprite(id);
        const img = decodePng(buf);
        // Must use the exact same routine the query path uses, otherwise the
        // reference and query fingerprints are framed differently.
        const fp = perceiver.canonicalFingerprint(img.data, img.width, img.height);

        entries.push({
          no: String(id).padStart(3, '0'),
          name: rec?.name || `#${id}`,
          enName: rec?.enName || '',
          types: rec?.types || [],
          typeNames: rec?.typeNames || [],
          color: rec?.color || null,
          colorCn: rec?.colorCn || null,
          total: rec?.total ?? 0,
          sprite: rec?.spriteSmall || SPRITE(id),
          fp,
        });
      } catch (err) {
        failures.push(`${id}: ${err.message}`);
      }
      done++;
      if (done % 25 === 0 || done === ids.length) {
        process.stdout.write(`\r  sprites ${done}/${ids.length}  (fail ${failures.length})`);
      }
    }
  }));

  entries.sort((a, b) => (+a.no) - (+b.no));

  const doc = {
    _meta: {
      description:
        '感知指纹库：由 PokeAPI 官方 96×96 精灵图离线计算，用于本地图像识别（无需视觉大模型）。',
      fingerprint: 'colour 64-bin RGB histogram + 16×16 aHash + 16×16 dHash + 4×4 edge grid + shape',
      sprite_source: 'https://github.com/PokeAPI/sprites (sprites/pokemon/{id}.png)',
      count: entries.length,
      built_at: new Date().toISOString(),
    },
    entries,
  };

  fs.writeFileSync(OUT, JSON.stringify(doc), 'utf8');
  console.log(`\n✓ image_fingerprints.json — ${entries.length} entries, ${(fs.statSync(OUT).size / 1024).toFixed(0)} KB`);
  if (failures.length) {
    console.log(`⚠ ${failures.length} failures:`, failures.slice(0, 10).join(' | '));
  }
}

main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
