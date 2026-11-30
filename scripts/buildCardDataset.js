#!/usr/bin/env node
/**
 * buildCardDataset.js — build the local Pokémon TCG card recognition library
 *
 * Source dataset: TheFusion21/PokemonCards (Hugging Face, ~13k cards).
 * Columns: id, image_url, caption, name, hp, set_name.
 * Card images are served by images.pokemontcg.io (reachable without auth).
 *
 * This script:
 *   1. Parses data/cards/train.csv (the raw dataset CSV).
 *   2. Downloads each card's LOW-RES image ({id}/{num}.png, ~240×330).
 *   3. Decodes + fingerprints it with the existing pure-JS perceptual matcher.
 *   4. Writes:
 *        data/cards/cards.json         full metadata (id/name/hp/set/image_url)
 *        data/cards/fingerprints.json  { entries: [{ id, fp }] }
 *
 * Matching is therefore 100% local (no AI / no recognition API). Images are
 * cached under data/cards/img/ so re-runs skip the network; if that folder is
 * deleted the UI falls back to the dataset's own CDN URLs for display only.
 *
 * Zero npm dependencies — built-in fetch (Node 22+) + ./modules/pngDecoder.
 *
 * Usage:
 *   node scripts/buildCardDataset.js [train.csv] [--limit N] [--only IDPREFIX]
 */

const fs = require('fs');
const path = require('path');
const { decodePng } = require('../modules/pngDecoder');
const perceiver = require('../modules/imagePerceiver');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data', 'cards');
const IMG = path.join(DATA, 'img');
const CARDS_OUT = path.join(DATA, 'cards.json');
const FP_OUT = path.join(DATA, 'fingerprints.json');

const CONCURRENCY = 24;
const RETRIES = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── argument parsing ─────────────────────────────────────────
const args = process.argv.slice(2);
let csvPath = path.join(DATA, 'train.csv');
let limit = Infinity;
let only = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--limit') limit = parseInt(args[++i], 10) || Infinity;
  else if (args[i] === '--only') only = args[++i];
  else csvPath = args[i];
}

// ── CSV parse (quoted fields, RFC-4180-ish) ──────────────────
function parseCSV(t) {
  const rows = [];
  let row = [], cur = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"') {
        if (t[i + 1] === '"') { cur += '"'; i++; }
        else q = false;
      } else cur += c;
    } else {
      if (c === '"') q = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += c;
    }
  }
  if (cur.length || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

/** image_url uses `_hires.png`; the low-res sibling drops the `_hires`. */
function lowResUrl(imageUrl) {
  if (/\/[^/]+_hires\.png$/i.test(imageUrl)) return imageUrl.replace(/_hires\.png$/i, '.png');
  return imageUrl;
}

function localImgPath(id) {
  return path.join(IMG, `${id.replace(/[^\w-]/g, '_')}.png`);
}

async function downloadCard(card, attempt = 1) {
  const url = card.image_url_low;
  const file = localImgPath(card.id);
  if (fs.existsSync(file) && fs.statSync(file).size > 0) return fs.readFileSync(file);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(25000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('empty body');
    fs.writeFileSync(file, buf);
    return buf;
  } catch (err) {
    if (attempt < RETRIES) { await sleep(400 * attempt); return downloadCard(card, attempt + 1); }
    throw err;
  }
}

async function main() {
  fs.mkdirSync(DATA, { recursive: true });
  fs.mkdirSync(IMG, { recursive: true });

  if (!fs.existsSync(csvPath)) {
    console.error(`✗ 找不到数据集 CSV：${csvPath}`);
    console.error('  请先从 TheFusion21/PokemonCards 下载 train.csv 放到 data/cards/');
    process.exit(1);
  }

  const txt = fs.readFileSync(csvPath, 'utf8');
  const rows = parseCSV(txt);
  const header = rows[0];
  const ci = { id: 0, image_url: 1, name: 3, hp: 4, set_name: 5 };

  let cards = rows.slice(1).filter((r) => r.length >= 6).map((r) => {
    const imageUrl = r[ci.image_url] || '';
    return {
      id: r[ci.id] || '',
      image_url: imageUrl,
      image_url_low: lowResUrl(imageUrl),
      name: r[ci.name] || '',
      hp: r[ci.hp] || '',
      set_name: r[ci.set_name] || '',
    };
  }).filter((c) => c.id && c.image_url_low);

  if (only) cards = cards.filter((c) => c.id.startsWith(only));
  if (Number.isFinite(limit)) cards = cards.slice(0, limit);

  console.log(`共 ${cards.length} 张卡牌待处理（并发 ${CONCURRENCY}）`);

  const entries = [];   // { id, fp }
  const failures = [];
  let done = 0;
  const queue = cards.slice();
  const t0 = Date.now();

  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) {
      const card = queue.shift();
      try {
        const buf = await downloadCard(card);
        const img = decodePng(buf);
        const fp = perceiver.canonicalFingerprint(img.data, img.width, img.height);
        entries.push({ id: card.id, fp });
      } catch (err) {
        failures.push(`${card.id}: ${err.message}`);
      }
      done++;
      if (done % 50 === 0 || done === cards.length) {
        const el = ((Date.now() - t0) / 1000).toFixed(0);
        process.stdout.write(`\r  进度 ${done}/${cards.length}  失败 ${failures.length}  用时 ${el}s`);
      }
    }
  }));
  console.log('');

  // ── write fingerprint library ─────────────────────────────
  const fpIds = new Set(entries.map((e) => e.id));
  entries.sort((a, b) => (a.id < b.id ? -1 : 1));

  const fpDoc = {
    _meta: {
      description: '宝可梦卡牌感知指纹库：由 TheFusion21/PokemonCards 离线计算，用于本地卡牌识别（无 AI/无识别 API）。',
      fingerprint: 'colour 64-bin RGB histogram + 16×16 aHash + 16×16 dHash + 4×4 edge grid + shape',
      source: 'https://huggingface.co/datasets/TheFusion21/PokemonCards',
      image_host: 'https://images.pokemontcg.io',
      count: entries.length,
      built_at: new Date().toISOString(),
    },
    entries,
  };
  fs.writeFileSync(FP_OUT, JSON.stringify(fpDoc), 'utf8');

  // ── write metadata (all cards, with a has_fp flag) ────────
  const cardsDoc = {
    _meta: {
      description: 'TheFusion21/PokemonCards 卡牌元数据（id/name/hp/set_name/image_url）。',
      source: 'https://huggingface.co/datasets/TheFusion21/PokemonCards',
      total: cards.length,
      with_fingerprint: entries.length,
      built_at: new Date().toISOString(),
    },
    cards: cards.map((c) => ({ ...c, has_fp: fpIds.has(c.id) })),
  };
  fs.writeFileSync(CARDS_OUT, JSON.stringify(cardsDoc), 'utf8');

  console.log(`\n✓ 完成`);
  console.log(`  卡牌总数      ${cards.length}`);
  console.log(`  指纹成功      ${entries.length}`);
  console.log(`  失败          ${failures.length}`);
  console.log(`  cards.json     ${(fs.statSync(CARDS_OUT).size / 1024).toFixed(0)} KB`);
  console.log(`  fingerprints   ${(fs.statSync(FP_OUT).size / 1024).toFixed(0)} KB`);
  if (failures.length) {
    console.log(`  失败样例：`);
    failures.slice(0, 15).forEach((f) => console.log(`    - ${f}`));
  }
}

main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
