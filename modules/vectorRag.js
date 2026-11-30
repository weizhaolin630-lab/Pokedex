/**
 * Module 4: Hybrid retrieval — BM25 (lexical) + dense embeddings (semantic)
 *
 * Retrieval runs two independent channels over the same 493-document corpus
 * and fuses them with Reciprocal Rank Fusion:
 *
 *   channel A  BM25 over char-bigram / word tokens
 *              strong on exact and partial surface forms
 *   channel B  dense vectors from modules/embeddings.js
 *              strong on paraphrase ("能喷水的乌龟", "会放电的老鼠")
 *
 * Fusion: score(d) = Σ_channel weight_ch / (k + rank_ch(d))
 * RRF is rank-based, so the two channels need no score calibration — which
 * matters because cosine similarity and BM25 live on different scales.
 *
 * IMPORTANT — this module never decides *whether* a query is about a
 * Pokémon. Calibration on this corpus showed that similarity scores of
 * legitimate descriptions and of small talk overlap badly ("你好" scored
 * 0.223 against 迷你龙 while a valid "绿色的龙" scored 0.142). Classification
 * is JEV's job; retrieval only proposes candidates.
 */

const config = require('../config');
const dataset = require('./localDataset');
const embeddings = require('./embeddings');

const R = config.retrieval || {};

let _tfidf = null;        // { vocab, idf, vectors, docs }  BM25 side
let _indexRef = null;
let _buildMs = null;

// ── BM25 lexical index ───────────────────────────────────────
const K1 = 1.4;
const B = 0.75;

function buildIndex(force = false) {
  if (_tfidf && !force) return;

  const t0 = Date.now();
  const index = dataset.getIndex();
  _indexRef = index;

  const docs = index.map((p) => embeddings.tokenize(embeddings.documentText(p)));

  const df = new Map();
  let totalLen = 0;
  for (const toks of docs) {
    totalLen += toks.length;
    const seen = new Set();
    for (const t of toks) if (!seen.has(t)) { seen.add(t); df.set(t, (df.get(t) || 0) + 1); }
  }
  const avgdl = totalLen / Math.max(1, docs.length);
  const N = docs.length;
  const idf = new Map();
  for (const [t, f] of df) idf.set(t, Math.log(1 + (N - f + 0.5) / (f + 0.5)));

  const docTf = docs.map((toks) => {
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    return { tf, len: toks.length };
  });

  _tfidf = { df, idf, docTf, avgdl, N };
  _buildMs = Date.now() - t0;
}

function bm25(query, limit) {
  buildIndex();
  const qTerms = [...new Set(embeddings.tokenize(query).filter((t) => _tfidf.idf.has(t)))];
  if (!qTerms.length) return [];

  const scores = new Float64Array(_tfidf.N);
  for (const t of qTerms) {
    const idf = _tfidf.idf.get(t);
    for (let d = 0; d < _tfidf.N; d++) {
      const f = _tfidf.docTf[d].tf.get(t);
      if (!f) continue;
      const denom = f + K1 * (1 - B + (B * _tfidf.docTf[d].len) / _tfidf.avgdl);
      scores[d] += idf * ((f * (K1 + 1)) / denom);
    }
  }

  const ranked = [];
  for (let d = 0; d < _tfidf.N; d++) if (scores[d] > 0) ranked.push({ i: d, score: scores[d] });
  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit).map((r) => ({ index: r.i, pokemon: _indexRef[r.i], score: r.score }));
}

function dense(query, limit) {
  return embeddings.search(query, limit).map((r) => ({
    index: _indexRef.indexOf(r.pokemon),
    pokemon: r.pokemon,
    score: r.score,
  })).filter((r) => r.index >= 0);
}

// ── Hybrid search ────────────────────────────────────────────
/**
 * @param {string} query user's descriptive text
 * @param {number} limit max results
 * @returns {Array} Pokémon records annotated with `_rag_score` and the
 *                  per-channel contributions (`_channels`).
 */
function search(query, limit = 5) {
  if (!query || !query.trim()) return [];
  buildIndex();

  const pool = R.candidates || 40;
  const lex = bm25(query, pool);
  const den = dense(query, pool);
  if (!lex.length && !den.length) return [];

  // Weighted score fusion. Each channel is normalised by its own maximum so
  // BM25 counts and cosine similarities become comparable, then the two
  // channels are mixed with configured weights (dense leads, because
  // descriptive queries are paraphrases rather than verbatim matches).
  // Reciprocal-rank fusion is still available via retrieval.fusion='rrf'.
  const maxLex = lex.length ? lex[0].score : 1;
  const maxDen = den.length ? den[0].score : 1;
  const useRrf = R.fusion === 'rrf';
  const k = R.rrfK || 60;
  const wL = R.lexicalWeight ?? 0.35;
  const wD = R.denseWeight ?? 0.65;

  const fused = new Map();
  const bump = (key, pokemon) => {
    if (!fused.has(key)) fused.set(key, { pokemon, score: 0, channels: {} });
    return fused.get(key);
  };

  lex.forEach((hit, rank) => {
    const e = bump(hit.pokemon.no, hit.pokemon);
    e.score += useRrf ? wL / (k + rank + 1) : wL * (hit.score / maxLex);
    e.channels.lexical = { rank: rank + 1, score: +hit.score.toFixed(4) };
  });
  den.forEach((hit, rank) => {
    const e = bump(hit.pokemon.no, hit.pokemon);
    e.score += useRrf ? wD / (k + rank + 1) : wD * (hit.score / maxDen);
    e.channels.dense = { rank: rank + 1, score: +hit.score.toFixed(4) };
  });

  // The mirror keeps #387-#493 so out-of-range names can be reported
  // precisely, but answers are only served for #1-#386. Retrieval must
  // therefore prefer in-scope candidates, otherwise a Gen 4 look-alike
  // (e.g. 小火焰猴 for "会喷火的猴子") outranks the answerable species.
  for (const e of fused.values()) {
    const num = parseInt(e.pokemon.no, 10);
    if (num > config.scope.maxId) e.score *= R.outOfScopeFactor ?? 0.75;
  }

  const maxScore = Math.max(...[...fused.values()].map((e) => e.score)) || 1;

  return [...fused.values()]
    .map((e) => ({
      ...e.pokemon,
      _rag_score: +(e.score / maxScore).toFixed(4),
      _channels: e.channels,
    }))
    .filter((p) => {
      // Keep only results whose dense similarity clears the junk floor, or
      // that the lexical channel matched strongly enough on its own.
      const d = p._channels.dense;
      const l = p._channels.lexical;
      return (d && d.score >= (R.minScore ?? 0.02)) || (l && l.rank <= 3);
    })
    .sort((a, b) => b._rag_score - a._rag_score)
    .slice(0, limit);
}

/** Raw dense similarity (used for diagnostics and the RAG quality report). */
function semanticScore(query, limit = 5) {
  return embeddings.search(query, limit).map((r) => ({
    name: r.pokemon.name, no: r.pokemon.no, score: +r.score.toFixed(4),
  }));
}

function getInfo() {
  buildIndex();
  const emb = embeddings.getInfo();
  return {
    type: 'hybrid',
    channels: ['bm25', 'dense-rri'],
    documents: _tfidf.N,
    vocabulary: _tfidf.idf.size,
    avg_doc_len: +_tfidf.avgdl.toFixed(1),
    build_ms: _buildMs,
    fusion: R.fusion === 'rrf' ? 'reciprocal-rank-fusion' : 'weighted-score-fusion',
    weights: { lexical: R.lexicalWeight ?? 0.35, dense: R.denseWeight ?? 0.68 },
    rrf_k: R.rrfK || 60,
    embedding: emb,
  };
}

module.exports = { search, semanticScore, buildIndex, getInfo, tokenize: embeddings.tokenize };
