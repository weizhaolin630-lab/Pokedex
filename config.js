/**
 * Pokedex Local Workflow - Configuration
 *
 * Centralized config for all modules: JEV API, LLM API, server settings,
 * confidence thresholds, and feature toggles.
 */

const path = require('path');

module.exports = {
  // ── Server ──────────────────────────────────────────────
  server: {
    port: process.env.PORT || 3456,
    publicDir: path.join(__dirname, 'public'),
    dataDir: path.join(__dirname, 'data'),
    corsOrigin: '*',
  },

  // ── TypeSafe / JEV API ──────────────────────────────────
  // System One model for fast, typed classification.
  // Returns probabilities, not generated text — ideal for routing.
  jev: {
    // No key is hard-coded here. Each user supplies their own TypeSafe/JEV key
    // through the frontend's settings panel; it is kept only in the browser's
    // localStorage and sent per-request, never persisted on the server. Set
    // TYPESAFE_API_KEY to pre-configure a server-side key (optional).
    apiKey: process.env.TYPESAFE_API_KEY || '',
    endpoint: process.env.JEV_ENDPOINT || 'https://api.typesafe.ai/v1/systemone',
    model: process.env.JEV_MODEL || 'jev-latest',
    timeoutMs: Number(process.env.JEV_TIMEOUT_MS || 5000),   // 5s hard timeout
    retryCount: 1,         // one retry on 429/529
    retryDelayMs: 800,
  },

  // ── LLM API (for final response generation) ─────────────
  // Final-judgment LLM. Per the prompt's technical route, the flow is
  // "input → JSON structured → JEV probability classification → LLM renders
  // the verdict → structured output", and that final step runs on DeepSeek.
  // DeepSeek exposes an OpenAI-compatible /chat/completions endpoint.
  llm: {
    baseUrl: process.env.LLM_BASE_URL || 'https://api.deepseek.com',
    // IMPORTANT: no API key is hard-coded here. Each user supplies their own
    // DeepSeek key through the frontend's API settings panel; it is kept only
    // in the browser's localStorage and sent per-request, never persisted on
    // the server. Set LLM_API_KEY to pre-configure a server-side key for a
    // private single-owner deployment (optional).
    apiKey: process.env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || 'deepseek-chat',
    endpoint: '/chat/completions',
    timeoutMs: 15000,
    maxTokens: 1200,       // cap output to keep cost low
    temperature: 0.3,     // low temp for factual responses
  },

  // ── Confidence thresholds ───────────────────────────────
  // Below these values, fallback logic kicks in.
  thresholds: {
    jevConfidence: 0.50,   // below → ask user for clarification
    jevFallback: 0.30,     // below → keyword-based classification
    llmRetry: 1,           // LLM retry count on failure
    // Cosine-similarity floor for TF-IDF vector recall — a JUNK FILTER,
    // not a relevance gate. Calibration on this dataset showed noise and
    // legitimate descriptions overlap: "你好" scored 0.223 (mini dragon)
    // while a valid "绿色的龙" scored only 0.142. Whether a query is about
    // Pokémon at all is decided by the JEV classification gate (which
    // runs BEFORE recall); this floor only drops near-zero matches.
    ragMinScore: 0.05,

    // ── Degraded-path recall evidence ──────────────────────
    // When JEV is unreachable the workflow has no classifier, so router's
    // keyword fallback must decide for itself whether a recall is trustworthy.
    // Measured on this corpus (see scripts/testRecallGate.js):
    //   '能喷水的乌龟'      fuzzy 0.78          → accept (single channel enough)
    //   '怎么做红烧肉'      fuzzy 0.40, hybrid agrees? no → reject
    //   '今天天气怎么样'    fuzzy 0.24, hybrid agrees? no → reject
    // A single channel must therefore clear recallMinScore; below that, BOTH
    // the lexical and the dense channel have to name the same Pokémon.
    recallMinScore: Number(process.env.RECALL_MIN_SCORE ?? 0.50),
    recallAgreementScore: Number(process.env.RECALL_AGREE_SCORE ?? 0.30),
  },

  // ── Embeddings / vector store ────────────────────────────
  // The dense index is trained locally with Reflective Random Indexing, so
  // retrieval works offline and needs no API key. Set provider:'api' together
  // with baseUrl/apiKey/model to delegate to a hosted embedding model
  // (OpenAI-compatible /v1/embeddings) — the retrieval code is identical.
  embeddings: {
    provider: process.env.EMBEDDINGS_PROVIDER || 'local',
    dim: 128,
    baseUrl: process.env.EMBEDDINGS_BASE_URL || '',
    endpoint: '/v1/embeddings',
    apiKey: process.env.EMBEDDINGS_API_KEY || '',
    model: process.env.EMBEDDINGS_MODEL || 'text-embedding-3-small',
    timeoutMs: 15000,
  },

  // ── Hybrid retrieval weights ─────────────────────────────
  retrieval: {
    // Reciprocal Rank Fusion constant (standard k = 60)
    rrfK: 60,
    lexicalWeight: Number(process.env.RETRIEVAL_W_LEXICAL ?? 0.35),  // BM25 channel
    denseWeight: Number(process.env.RETRIEVAL_W_DENSE ?? 0.68),      // embedding channel
    outOfScopeFactor: 0.75, // down-weight #387+ (kept only for out-of-range messages)
    fusion: process.env.RETRIEVAL_FUSION || 'score',   // 'score' | 'rrf'
    minScore: 0.02,       // dense floor: junk filter, not a relevance gate
    candidates: 40,       // per-channel candidate pool before fusion
  },

  // ── Offline image recognition ────────────────────────────
  vision: {
    // Tier 1: vision-capable LLM. With "smart routing" enabled, the local
    // perceiver runs FIRST and the vision model only fires when the local
    // top candidate is below minConfidentScore — so confident, cheap local
    // hits never spend tokens.
    enabled: true,
    timeoutMs: 20000,
    // Tier 2: local perceptual matcher against data/pokemon/image_fingerprints.json
    localEnabled: true,
    // NEW: run the local perceiver first, escalate to the vision LLM only
    // when the local result is not confident enough.
    smartRouting: true,
    // Minimum score for the top candidate to be reported as a confident hit
    // (drives both the "confident" flag and the smart-routing escalation).
    minConfidentScore: 0.82,
    maxCandidates: 5,
    // Reject a candidate list that is too flat to be informative
    minTopGap: 0.0,
    // Tier 1 needs a *multimodal* model. DeepSeek (text-only) cannot take
    // image input, so the vision tier uses its own model — decoupled from the
    // final-judgment LLM above. Uses Zhipu GLM-4V (OpenAI-compatible).
    llm: {
      baseUrl: process.env.VISION_LLM_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4',
      // No key is hard-coded. The user supplies it through the settings panel
      // (kept in localStorage, sent per-request). Set VISION_LLM_API_KEY to
      // pre-configure a server-side key (optional).
      apiKey: process.env.VISION_LLM_API_KEY || '',
      model: process.env.VISION_LLM_MODEL || 'glm-4v-plus',
      endpoint: '/chat/completions',
    },
  },

  // ── Web Search ──────────────────────────────────────────
  // Lightweight supplementary search when local DB misses.
  webSearch: {
    enabled: true,
    // Uses DuckDuckGo Instant Answer API (no key needed) as default.
    // Can be swapped for Bing/Google by changing endpoint + parser.
    endpoint: 'https://api.duckduckgo.com/',
    querySuffix: 'pokemon wiki',
    maxResults: 3,
    timeoutMs: 4000,
  },

  // ── Battle engine ────────────────────────────────────────
  // Local turn-based battle simulator (Gen III damage formula, level 100).
  // Reuses the type chart and index records — no network, no LLM.
  battle: {
    level: Number(process.env.BATTLE_LEVEL || 100),
    iv: 31,          // flat IV baseline for both sides
    ev: 0,           // flat EV baseline
    // Enemy move selection: 'best' picks highest expected damage.
    ai: 'best',
  },

  // ── Supported scope ──────────────────────────────────────
  // Requirement: cover Gen 1-3 only. Acceptance criterion #6 demands
  // that a Gen 4+ Pokémon be reported as OUT OF SCOPE, so the boundary
  // is #386 (Gen 3 / Deoxys). The local mirror keeps #387-#493 as well,
  // but those records are used only to produce a precise "out of range"
  // message (naming the generation and the number), never to answer.
  scope: {
    minId: 1,
    maxId: 386,            // Gen 1-3 upper bound (Deoxys #386)
    generations: '第一至第三世代',
    fallbackGame: '口袋妖怪：漆黑的魅影 5.0/EX',
  },
};
