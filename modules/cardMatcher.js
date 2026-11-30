/**
 * Module 15: Card Matcher — local Pokémon TCG card recognition
 *
 * Replaces the API/vision-LLM based image recognition with pure dataset
 * search + perceptual matching against TheFusion21/PokemonCards.
 *
 * Pipeline (100% local, no AI, no recognition API):
 *   uploaded PNG → decode → perceptual fingerprint → nearest neighbour over
 *   the pre-built card fingerprint library → top-1 + 3 runners-up.
 *
 * The fingerprint library is built offline by scripts/buildCardDataset.js:
 *   data/cards/fingerprints.json   { entries: [{ id, fp }] }
 *   data/cards/cards.json          { cards: [{ id, name, hp, set_name, image_url }] }
 *
 * Card images are cached under data/cards/img/ (served at /cards/{id}.png);
 * the front-end falls back to the dataset's own CDN URL if a local copy is
 * missing, so display never depends on recognition.
 */

const fs = require('fs');
const path = require('path');

const config = require('../config');
const dataset = require('./localDataset');
const pngDecoder = require('./pngDecoder');
const perceiver = require('./imagePerceiver');

const DATA_DIR = path.join(config.server.dataDir, 'cards');

// ── Lazy library / metadata ─────────────────────────────────
let _fpEntries = null;   // [{ id, fp, aBits, dBits }]
let _cards = null;       // Map id → card meta
let _loadError = null;

/** Convert a 64-char hex hash into a bit array, cached for the hot loop. */
function bitsFromHex(hex) {
  const bits = new Uint8Array(hex.length * 4);
  for (let i = 0; i < hex.length; i++) {
    const v = parseInt(hex[i], 16);
    bits[i * 4] = (v >> 3) & 1;
    bits[i * 4 + 1] = (v >> 2) & 1;
    bits[i * 4 + 2] = (v >> 1) & 1;
    bits[i * 4 + 3] = v & 1;
  }
  return bits;
}

function hamming(a, b) {
  const n = Math.min(a.length, b.length);
  let d = 0;
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) d++;
  return 1 - d / n;
}

function loadLibrary() {
  if (_fpEntries || _loadError) return _fpEntries || [];
  const file = path.join(DATA_DIR, 'fingerprints.json');
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    // Precompute the hash bits once so the per-candidate loop never re-parses
    // hex → bits (that was the dominant cost of matching 13k cards).
    _fpEntries = (doc.entries || []).map((e) => ({
      id: e.id,
      fp: e.fp,
      aBits: bitsFromHex(e.fp.aHash),
      dBits: bitsFromHex(e.fp.dHash),
    }));
  } catch (err) {
    _loadError = err.message;
    console.error('[CardMatcher] fingerprint library unavailable:', err.message);
    _fpEntries = [];
  }
  return _fpEntries;
}

function loadCards() {
  if (_cards || _loadError) return _cards || new Map();
  const file = path.join(DATA_DIR, 'cards.json');
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    _cards = new Map((doc.cards || []).map((c) => [c.id, c]));
  } catch (err) {
    _loadError = err.message;
    console.error('[CardMatcher] card metadata unavailable:', err.message);
    _cards = new Map();
  }
  return _cards;
}

/** Local thumbnail path if present (else the UI falls back to CDN). */
function localImageUrl(id) {
  return `/cards/${encodeURIComponent(String(id).replace(/[^\w-]/g, '_'))}.png`;
}

// ── Species linkage (best-effort bonus) ─────────────────────
// Normalise a TCG card name ("Absol G", "Dark Ampharos", "Alolan Exeggutor")
// back to a base species name, then resolve it against the local Pokédex so
// the UI can offer a "查看图鉴" link for the matched card.

const NAME_STRIP = [
  /^dark\s+/i, /^light\s+/i, /^rocket['’]s\s+/i, /^team\s+\w+['’]s\s+/i,
  /^blaine['’]s\s+/i, /^brock['’]s\s+/i, /^misty['’]s\s+/i, /^lt\.?\s*surge['’]s\s+/i,
  /^erika['’]s\s+/i, /^sabrina['’]s\s+/i, /^giovanni['’]s\s+/i, /^koga['’]s\s+/i,
  /^jasmine['’]s\s+/i, /^lance['’]s\s+/i, /^falkner['’]s\s+/i, /^whitney['’]s\s+/i,
  /^alolan\s+/i, /^galarian\s+/i, /^hisuian\s+/i, /^paldean\s+/i,
  /^shining\s+/i, /^crystal\s+/i, /^shadow\s+/i, /^lightning\s+/i,
  /\s+&\s+.+$/i,          // "Celebi & Venusaur-GX" → "Celebi"
  /\s*[-–]\s*(gx|ex|v|vmax|vstar|lv\.?x|star|prime|δ|delta)$/i,
  /\s+(gx|ex|fb|lv\.?x|v|vmax|vstar|prime|δ|delta|star)\s*$/i,
  /\s+(g|sp|gl|m|c|n)$/i,
  /\s+\d+$/i,
];
const NAME_STRIP_GX = /\s*[-–]?\s*gx\s*$/i;
const NAME_STRIP_EX = /\s*[-–]?\s*ex\s*$/i;
const NAME_STRIP_LEVEL = /(\s+l\.?v\.?|\s+lv\.?x?)\s*\d*\s*$/i;

function normaliseCardName(name) {
  let n = String(name || '').trim();
  if (!n) return '';
  // Multi-Pokémon tag-team cards → keep only the first half.
  n = n.replace(/\s*&\s*.+$/, '');
  n = n.replace(NAME_STRIP_LEVEL, '');
  n = n.replace(NAME_STRIP_GX, '').replace(NAME_STRIP_EX, '');
  for (const re of NAME_STRIP) n = n.replace(re, '').trim();
  return n.trim();
}

function resolveSpecies(cardName) {
  const base = normaliseCardName(cardName);
  if (!base || base.length < 2) return null;
  // Exact / alias / EN name first, then fuzzy as a fallback.
  let p = dataset.findPokemon(base);
  if (!p) {
    const f = dataset.fuzzySearch(base, 1)[0];
    if (f && f._match_score >= 0.6) p = f;
  }
  if (!p) return null;
  return {
    no: p.no,
    name: p.name,
    enName: p.enName,
    in_scope: parseInt(p.no, 10) <= config.scope.maxId,
    sprite: dataset.spriteUrl(p),
    // Fields the front-end "POKEMON CARD" window reuses for its text, so the
    // card image can be shown with the same species caption as before.
    types: p.types || [],
    typeNames: p.typeNames || [],
    genus: p.genus || p.category || '',
    entry: p.entry || '',
  };
}

// ── Matching ─────────────────────────────────────────────────

function sniffPng(buf) {
  return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
}

/**
 * Match an uploaded card image against the local card library.
 * @param {Buffer} buf raw image bytes (PNG — the front-end re-encodes)
 * @returns {{ success: boolean, matches: Array, meta: object }}
 */
function matchCard(buf) {
  if (!sniffPng(buf)) {
    return {
      success: false,
      error: { reason: 'unsupported_format', message: '卡牌识别只支持 PNG（请用浏览器 Canvas 重编码后上传）。' },
    };
  }

  let decoded;
  try {
    decoded = pngDecoder.decodePng(buf);
  } catch (err) {
    return { success: false, error: { reason: 'decode_failed', message: `PNG 解码失败：${err.message}` } };
  }

  const { width, height, data } = decoded;
  if (!width || !height || width < 8 || height < 8) {
    return { success: false, error: { reason: 'image_too_small', message: '图片尺寸过小，请上传至少 8×8 的卡牌图片。' } };
  }

  const entries = loadLibrary();
  if (!entries.length) {
    return { success: false, error: { reason: 'library_empty', message: `卡牌指纹库为空，请先运行 scripts/buildCardDataset.js` } };
  }

  const t0 = Date.now();
  // Fingerprint the query in several framings (canonical/full/trimmed/center/
  // mirrored), precompute each variant's hash bits once, then score against
  // every library card. Mirrors imagePerceiver.compare's weights exactly.
  const variants = perceiver.fingerprintAll(data, width, height)
    .map((v) => ({ ...v, aBits: bitsFromHex(v.fp.aHash), dBits: bitsFromHex(v.fp.dHash) }));

  const compareFast = (q, e) => {
    let colorDot = 0;
    for (let i = 0; i < 64; i++) colorDot += q.fp.color[i] * e.fp.color[i];
    const aSim = hamming(q.aBits, e.aBits);
    const dSim = hamming(q.dBits, e.dBits);
    let eL1 = 0;
    for (let i = 0; i < e.fp.edges.length; i++) eL1 += Math.abs(q.fp.edges[i] - e.fp.edges[i]);
    const eSim = Math.max(0, 1 - eL1 / 2);
    const aspectSim = 1 - Math.min(1, Math.abs(Math.log((q.fp.aspect || 1) / (e.fp.aspect || 1))) / Math.log(3));
    const fillSim = 1 - Math.min(1, Math.abs(q.fp.fill - e.fp.fill));
    const shapeSim = 0.65 * aspectSim + 0.35 * fillSim;
    const score = 0.30 * colorDot + 0.18 * aSim + 0.18 * dSim + 0.18 * eSim + 0.16 * shapeSim;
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
  };

  const scored = [];
  for (const entry of entries) {
    let best = -1, breakdown = null, crop = null;
    for (const v of variants) {
      const r = compareFast(v, entry);
      if (r.score > best) { best = r.score; breakdown = r.breakdown; crop = v.label; }
    }
    if (best >= 0) scored.push({ id: entry.id, score: best, breakdown, crop });
  }

  scored.sort((a, b) => b.score - a.score);
  const top4 = scored.slice(0, 4);

  const cards = loadCards();
  const matches = top4.map((s) => {
    const c = cards.get(s.id) || { id: s.id, name: s.id, hp: '', set_name: '', image_url: '' };
    return {
      id: s.id,
      name: c.name,
      hp: c.hp,
      set_name: c.set_name,
      image_url: c.image_url || c.image_url_low || '',
      image_url_low: c.image_url_low || '',
      local_image: localImageUrl(s.id),
      score: +s.score.toFixed(4),
      breakdown: s.breakdown,
      crop: s.crop,
      species: resolveSpecies(c.name),
    };
  });

  const top = matches[0] || null;
  const second = matches[1] || null;
  const gap = top && second ? +(top.score - second.score).toFixed(4) : (top ? top.score : 0);

  return {
    success: matches.length > 0,
    matches,
    meta: {
      image: { width, height, bytes: buf.length },
      library_size: entries.length,
      candidates_scored: entries.length,
      top_score: top?.score ?? null,
      top_gap: gap,
      elapsed_ms: Date.now() - t0,
      local: true,
      engine: 'card-dataset-matcher',
    },
  };
}

/** Lightweight status for /api/health and the settings tooltip. */
function getInfo() {
  return { library_size: loadLibrary().length, source: 'TheFusion21/PokemonCards' };
}

module.exports = { matchCard, resolveSpecies, normaliseCardName, getInfo, localImageUrl };
