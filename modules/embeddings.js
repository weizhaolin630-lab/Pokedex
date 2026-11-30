/**
 * Module 9: Embeddings — dense distributional vectors, built locally
 *
 * Two layers:
 *
 *  1. LEXICAL  — TF-IDF over char-bigrams / words (see vectorRag.js)
 *  2. DENSE    — this module. Term vectors are learned from the local corpus
 *                with Reflective Random Indexing (RRI):
 *
 *                  R_t          random ±1 index vector (dim D, ~15 % non-zero)
 *                  d            = Σ_t tfidf(t,d) · R_t      document context
 *                  t̂            = Σ_{d ∋ t} d                term distribution
 *                  ŵ_t          = L2(t̂)                       (semantic term vector)
 *                  v_d          = L2( Σ_t tfidf(t,d) · ŵ_t )  final document vector
 *
 *                Because t̂ aggregates the contexts a term appears in, terms
 *                that share contexts (龙/翼/巨大, 龟/壳/水) end up close —
 *                which is exactly the "describe it without naming it" recall
 *                the router needs. No model download, no npm package, no API.
 *
 * Vectors are persisted to data/pokemon/embeddings.json as int8-quantised
 * base64 (493 × 300 bytes ≈ 200 KB) and invalidated by a corpus hash, so the
 * index is built once and reused across restarts.
 *
 * An OpenAI-compatible embedding endpoint can be plugged in through
 * config.embeddings.provider = 'api'; the local provider stays the default
 * because it needs no key and no network.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const dataset = require('./localDataset');

const CFG = config.embeddings || {};
const DIM = CFG.dim || 300;
const STORE = path.join(config.server.dataDir, 'pokemon', 'embeddings.json');

let _vocab = null;        // Map<term, index>
let _df = null;           // Map<term, docFrequency>
let _idf = null;          // Map<term, idf>
let _vectors = null;      // Array<Float32Array(DIM)>
let _indexRef = null;     // dataset index
let _meta = null;

// ── Tokenizer ────────────────────────────────────────────────
/**
 * Split text into searchable terms.
 * CJK → character bigrams (+ single chars); Latin → whole words.
 * Bigrams carry most of the meaning for Chinese short queries.
 */
function tokenize(text) {
  if (!text) return [];
  const out = [];
  const lower = String(text).toLowerCase();

  for (const w of lower.match(/[a-z][a-z0-9]{1,}/g) || []) out.push(w);

  const cn = text.match(/[\u4e00-\u9fff]/g) || [];
  for (let i = 0; i < cn.length - 1; i++) out.push(cn[i] + cn[i + 1]);
  for (const c of cn) out.push(c);

  for (const c of text.match(/[\u30a0-\u30ff]/g) || []) out.push(c);
  return out;
}

// ── Feature lexicon ──────────────────────────────────────────
// Structured values are mapped to the words players actually type, so a
// description such as "海里的神兽" can reach 盖欧卡 even though neither
// "神兽" nor "海里" appears in its Pokédex text.
let _lexicon = null;
function lexicon() {
  if (_lexicon) return _lexicon;
  try {
    const file = path.join(config.server.dataDir, 'sources', 'feature_lexicon.json');
    _lexicon = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    _lexicon = {};
    console.warn('[Embeddings] feature_lexicon.json missing — feature expansion disabled');
  }
  return _lexicon;
}

function expansionTokens(p) {
  const L = lexicon();
  const out = [];
  for (const t of p.types || []) if (L.byType?.[t]) out.push(...L.byType[t]);
  if (p.color && L.byColor?.[p.color]) out.push(...L.byColor[p.color]);
  if (p.shape && L.byShape?.[p.shape]) out.push(...L.byShape[p.shape]);
  if (p.habitat && L.byHabitat?.[p.habitat]) out.push(...L.byHabitat[p.habitat]);
  if (p.isLegendary && L.byRarity?.legendary) out.push(...L.byRarity.legendary);
  if (p.isMythical && L.byRarity?.mythical) out.push(...L.byRarity.mythical);
  // Genus keyword map also applies to the name itself: 水箭龟 is classified
  // 甲壳宝可梦 but is still what a player calls "乌龟".
  for (const [k, words] of Object.entries(L.byGenus || {})) {
    if ((p.genus && p.genus.includes(k)) || (p.name && p.name.includes(k))) out.push(...words);
  }
  return out;
}

/**
 * Feature channels concatenated into one document per Pokémon.
 *
 * Deliberately excludes the long English flavor text and the generated
 * strategy prose: they contribute thousands of one-off tokens that inflate
 * the vocabulary (and therefore the persisted index) without improving
 * recall. The Chinese Pokédex text carries the descriptive vocabulary that
 * "describe it without naming it" queries actually hit.
 */
function documentText(p) {
  const expansion = expansionTokens(p);
  // 御三家：让「水系御三家」「初代御三家」这类查询能命中对应初始宝可梦。
  const starter = p.starterInfo
    ? [`御三家`, `${p.starterInfo.element}系御三家`, `${p.starterInfo.generation}御三家`].join(' ')
    : '';
  return [
    p.name, p.enName, p.jpName, p.twName, p.romaji,
    (p.aliases || []).join(' '),
    p.genus,
    (p.typeNames || []).join(' '),
    p.colorCn, p.shapeCn, p.habitatCn,
    (p.eggGroups || []).join(' '),
    (p.abilityList || []).map((a) => a.nameCn).join(' '),
    (p.signatureMoves || []).join(' '),
    p.entry,
    expansion.join(' '),
    starter,
  ].filter(Boolean).join(' ');
}

const DOCS = () => dataset.getIndex().map(documentText);

// ── Random index vectors ─────────────────────────────────────
/**
 * Deterministic sparse random vector for a term (xorshift32 seeded by hash).
 * ~15 % of the dimensions are ±1, the rest 0 — the standard random-indexing
 * sparsity that keeps the projection nearly orthogonal.
 */
function randomIndexVector(term) {
  let h = 2166136261 ^ term.length;
  for (let i = 0; i < term.length; i++) {
    h ^= term.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const v = new Float32Array(DIM);
  let s = h >>> 0 || 1;
  const nz = Math.max(8, Math.round(DIM * 0.15));
  for (let k = 0; k < nz; k++) {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    const dim = s % DIM;
    v[dim] = (s >>> 16) & 1 ? 1 : -1;
  }
  return v;
}

const l2 = (v) => {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  return Math.sqrt(s) || 1;
};
function normalize(v) {
  const n = l2(v);
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}
const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

// ── Quantisation (int8 ↔ base64) ─────────────────────────────
const QUANT_SCALE = 127;
function encodeVector(v) {
  const bytes = Buffer.alloc(v.length);
  for (let i = 0; i < v.length; i++) {
    bytes[i] = Math.max(-127, Math.min(127, Math.round(v[i] * QUANT_SCALE))) & 0xff;
  }
  return bytes.toString('base64');
}
function decodeVector(b64) {
  const bytes = Buffer.from(b64, 'base64');
  const v = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    const signed = bytes[i] > 127 ? bytes[i] - 256 : bytes[i];
    v[i] = signed / QUANT_SCALE;
  }
  return v;
}

// ── Corpus hash (cache invalidation) ─────────────────────────
function corpusHash(texts) {
  let h = 2166136261;
  for (const t of texts) {
    for (let i = 0; i < t.length; i++) {
      h ^= t.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  }
  return (h >>> 0).toString(16);
}

// ── Build ────────────────────────────────────────────────────
/**
 * Build term/document vectors with Reflective Random Indexing.
 * @param {string[]} texts
 * @param {string} hash
 */
function buildVectors(texts, hash) {
  const t0 = Date.now();

  // 1. Tokenise & build vocabulary / document frequency
  const tokenised = texts.map(tokenize);
  const df = new Map();
  for (const toks of tokenised) {
    const seen = new Set();
    for (const t of toks) if (!seen.has(t)) { seen.add(t); df.set(t, (df.get(t) || 0) + 1); }
  }

  const vocab = new Map();
  let i = 0;
  for (const t of df.keys()) vocab.set(t, i++);

  const N = texts.length;
  const idf = new Map();
  for (const [t, f] of df) idf.set(t, Math.log((N + 1) / (f + 0.5)));

  // 2. Term frequency vectors (sparse, L2-normalised)
  const docTf = tokenised.map((toks) => {
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    let norm = 0;
    const weighted = new Map();
    for (const [t, c] of tf) {
      const w = (1 + Math.log(c)) * (idf.get(t) || 0);
      if (w > 0) { weighted.set(t, w); norm += w * w; }
    }
    norm = Math.sqrt(norm) || 1;
    for (const [t, w] of weighted) weighted.set(t, w / norm);
    return weighted;
  });

  // 3. Pass A — document context vectors  d = Σ w(t,d) · R_t
  const cache = new Map();
  const randomOf = (term) => {
    if (!cache.has(term)) cache.set(term, randomIndexVector(term));
    return cache.get(term);
  };
  const docVecs = docTf.map((weighted) => {
    const v = new Float32Array(DIM);
    for (const [t, w] of weighted) {
      const r = randomOf(t);
      for (let k = 0; k < DIM; k++) v[k] += w * r[k];
    }
    return normalize(v);
  });

  // 4. Pass B — term distribution vectors  t̂ = Σ_{d ∋ t} d
  const termAcc = new Map();
  for (let d = 0; d < docVecs.length; d++) {
    const dv = docVecs[d];
    for (const t of docTf[d].keys()) {
      let acc = termAcc.get(t);
      if (!acc) { acc = new Float32Array(DIM); termAcc.set(t, acc); }
      for (let k = 0; k < DIM; k++) acc[k] += dv[k];
    }
  }
  const termVec = new Map();
  for (const [t, acc] of termAcc) {
    const seen = new Map();
    let norm = 0;
    for (let k = 0; k < DIM; k++) { norm += acc[k] * acc[k]; }
    norm = Math.sqrt(norm) || 1;
    const v = new Float32Array(DIM);
    for (let k = 0; k < DIM; k++) v[k] = (acc[k] / norm) * (1 / Math.sqrt(df.get(t) || 1));
    termVec.set(t, normalize(v));
  }
  // Terms seen only once have no usable context — fall back to their random vector
  for (const t of vocab.keys()) {
    if (!termVec.has(t)) termVec.set(t, normalize(randomOf(t)));
  }

  // 5. Final document vectors  v_d = L2( Σ w(t,d) · ŵ_t )
  const vectors = docTf.map((weighted) => {
    const v = new Float32Array(DIM);
    for (const [t, w] of weighted) {
      const tv = termVec.get(t);
      if (!tv) continue;
      for (let k = 0; k < DIM; k++) v[k] += w * tv[k];
    }
    return normalize(v);
  });

  return {
    vocab, df, idf, termVec, vectors,
    buildMs: Date.now() - t0,
    hash, N,
  };
}

// ── Persistence ──────────────────────────────────────────────
function vectorizeQuery(text) {
  const toks = tokenize(text);
  if (!toks.length) return null;
  const tf = new Map();
  for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
  let norm = 0;
  const weighted = new Map();
  for (const [t, c] of tf) {
    const idf = _idf.get(t);
    // Terms absent from the corpus are still usable: their deterministic
    // random index vector gives a near-orthogonal probe that contributes
    // little, which is the correct behaviour for an unknown word.
    const w = (1 + Math.log(c)) * (idf === undefined ? 0.35 : idf);
    if (w > 0) { weighted.set(t, w); norm += w * w; }
  }
  if (!weighted.size) return null;
  norm = Math.sqrt(norm) || 1;

  const v = new Float32Array(DIM);
  for (const [t, w] of weighted) {
    let tv = _termVec.get(t);
    if (!tv) {
      // Not persisted (hapax term) or unseen — fall back to the deterministic
      // random probe so cold-built and disk-loaded indexes behave identically.
      tv = normalize(randomIndexVector(t));
      _termVec.set(t, tv);
    }
    const ww = w / norm;
    for (let k = 0; k < DIM; k++) v[k] += ww * tv[k];
  }
  return normalize(v);
}

let _termVec = null;

/**
 * Ensure the dense index is available. Loads from disk when the corpus hash
 * matches, otherwise rebuilds and persists.
 */
function ensureIndex(force = false) {
  if (_vectors && !force) return;

  const texts = DOCS();
  const hash = corpusHash(texts);
  _indexRef = dataset.getIndex();

  if (!force && fs.existsSync(STORE)) {
    try {
      const doc = JSON.parse(fs.readFileSync(STORE, 'utf8'));
      if (doc._meta?.corpus_hash === hash && doc._meta?.dim === DIM) {
        _vectors = doc.vectors.map((b64) => decodeVector(b64));
        _vocab = new Map(Object.entries(doc.vocab));
        // Object.entries yields strings — coerce back to numbers before any
        // arithmetic, otherwise `f + 0.5` silently becomes string concat.
        _df = new Map(Object.entries(doc.df).map(([t, f]) => [t, Number(f)]));
        _idf = new Map();
        for (const [t, f] of _df) _idf.set(t, Math.log((texts.length + 1) / (f + 0.5)));
        _termVec = new Map();
        for (const [t, b64] of Object.entries(doc.term_vectors)) _termVec.set(t, decodeVector(b64));
        _meta = { ...doc._meta, loaded_from_disk: true };
        return;
      }
    } catch (err) {
      console.warn('[Embeddings] cache unreadable, rebuilding:', err.message);
    }
  }

  const built = buildVectors(texts, hash);
  _vocab = built.vocab;
  _df = built.df;
  _idf = built.idf;
  _termVec = built.termVec;
  _vectors = built.vectors;

  // Only terms shared by at least two documents are worth persisting: a
  // hapax term can never help rank one document against another, and at load
  // time it falls back to its deterministic random index vector.
  const termVectors = {};
  for (const [t, v] of built.termVec) {
    if ((built.df.get(t) || 0) >= 2) termVectors[t] = encodeVector(v);
  }

  _meta = {
    description: 'Reflective Random Indexing 语义嵌入（本地训练，无外部依赖）',
    model: 'rri-tfidf',
    dim: DIM,
    corpus_hash: hash,
    documents: texts.length,
    vocabulary: built.vocab.size,
    build_ms: built.buildMs,
    quantisation: 'int8 / 127, base64',
    built_at: new Date().toISOString(),
  };

  try {
    fs.writeFileSync(STORE, JSON.stringify({
      _meta,
      vocab: Object.fromEntries(built.vocab),
      df: Object.fromEntries(built.df),
      vectors: built.vectors.map(encodeVector),
      term_vectors: termVectors,
    }), 'utf8');
  } catch (err) {
    console.warn('[Embeddings] could not persist index:', err.message);
  }
}

// ── Search ───────────────────────────────────────────────────
/**
 * Dense semantic search.
 * @param {string} query
 * @param {number} limit
 * @returns {Array<{pokemon:object, score:number}>} sorted descending
 */
function search(query, limit = 5) {
  ensureIndex();
  const qv = vectorizeQuery(query);
  if (!qv) return [];

  const scored = [];
  for (let i = 0; i < _vectors.length; i++) {
    const s = dot(qv, _vectors[i]);
    if (s > 0) scored.push({ pokemon: _indexRef[i], score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/** Nearest neighbours of a Pokémon (by index in the dataset). */
function similar(name, limit = 5) {
  ensureIndex();
  const idx = _indexRef.findIndex((p) => p.name === name || p.no === name);
  if (idx < 0) return [];
  const base = _vectors[idx];
  return _indexRef
    .map((p, i) => ({ pokemon: p, score: dot(base, _vectors[i]) }))
    .filter((x) => x.pokemon.no !== _indexRef[idx].no)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function getInfo() {
  ensureIndex();
  return {
    provider: CFG.provider || 'local',
    model: _meta?.model || 'rri-tfidf',
    dim: DIM,
    documents: _vectors?.length || 0,
    vocabulary: _vocab?.size || 0,
    build_ms: _meta?.build_ms || null,
    loaded_from_disk: !!_meta?.loaded_from_disk,
    cache: path.relative(path.join(__dirname, '..'), STORE).replace(/\\/g, '/'),
  };
}

// ── Optional remote provider (OpenAI-compatible) ─────────────
/**
 * Fetch embeddings from a configured endpoint. Not used by default: the
 * local provider needs no key and no network. Kept so a deployment can swap
 * in a hosted model without touching the retrieval code.
 */
async function embedRemote(texts) {
  const url = `${CFG.baseUrl || ''}${CFG.endpoint || '/v1/embeddings'}`;
  if (!CFG.apiKey || !CFG.baseUrl) throw new Error('embeddings.apiKey / baseUrl not configured');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CFG.apiKey}` },
    body: JSON.stringify({ model: CFG.model || 'text-embedding-3-small', input: texts }),
    signal: AbortSignal.timeout(CFG.timeoutMs || 15000),
  });
  if (!res.ok) throw new Error(`embedding endpoint ${res.status}`);
  const data = await res.json();
  return data.data.map((d) => Float32Array.from(d.embedding));
}

module.exports = {
  tokenize, documentText, ensureIndex, buildVectors,
  search, similar, getInfo, vectorizeQuery, embedRemote,
  DIM,
};
