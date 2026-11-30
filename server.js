/**
 * Pokedex Local Workflow Engine
 *
 * A self-contained Node.js server that orchestrates the full
 * workflow without FastGPT:
 *
 *   User Input
 *     → JEV Classifier (TypeSafe API)
 *     → Router (program logic + local dataset)
 *     → Web Search (optional supplement)
 *     → AI Responder (LLM, minimal tokens)
 *     → Formatter (Markdown + visual JSON)
 *     → Response
 *
 * Zero external npm dependencies — uses only Node.js built-ins.
 * Run: node server.js  (then open http://localhost:3456)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const jevClassifier = require('./modules/jevClassifier');
const router = require('./modules/router');
const webSearch = require('./modules/webSearch');
const aiResponder = require('./modules/aiResponder');
const formatter = require('./modules/formatter');
const dataset = require('./modules/localDataset');
const vectorRag = require('./modules/vectorRag');
const imageProcessor = require('./modules/imageProcessor');
const cardMatcher = require('./modules/cardMatcher');
const comparison = require('./modules/comparison');
const battleEngine = require('./modules/battleEngine');

const PORT = config.server.port;
const PUBLIC_DIR = config.server.publicDir;

// ── MIME types ───────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.gba': 'application/octet-stream',
  '.sav': 'application/octet-stream',
};

// ── Main workflow ────────────────────────────────────────────

/**
 * Execute the full pipeline for a user query.
 * @param {string} userInput
 * @param {object} [llmOverride] - per-request LLM credentials from the client
 *   ({ apiKey, baseUrl?, model? }), forwarded to the AI responder.
 * @returns {Promise<object>} final response payload
 */
async function executeWorkflow(userInput, llmOverride) {
  const traceId = `trace_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const startTime = Date.now();

  console.log(`\n[${traceId}] Workflow started: "${userInput.substring(0, 80)}"`);

  // ── Step 1: JEV Classification ───────────────────────────
  console.log(`[${traceId}] Step 1: JEV classification...`);
  const jevResult = await jevClassifier.classify(userInput, { apiKey: llmOverride?.jevApiKey });

  if (jevResult.success) {
    const c = jevResult.classification;
    console.log(`[${traceId}] JEV result: type=${c.request_type} conf=${c.request_type_confidence.toFixed(2)} comp=${c.is_comparison.toFixed(2)} loc=${c.is_location_query.toFixed(2)}`);
  } else {
    console.log(`[${traceId}] JEV failed: ${jevResult.error.reason} — using fallback`);
  }

  // ── Step 2: Routing ──────────────────────────────────────
  console.log(`[${traceId}] Step 2: routing...`);
  const routed = await router.route(jevResult, userInput);
  console.log(`[${traceId}] Route: ${routed.route} | pokemon: [${routed.pokemon_names.join(', ')}]`);

  // ── Step 3: Web Search (if needed) ───────────────────────
  // Web search is triggered inside aiResponder when local data is missing.
  // This step is logged here for traceability.
  if (shouldLogWebSearch(routed)) {
    console.log(`[${traceId}] Step 3: web search will be triggered (local data missing)`);
  } else {
    console.log(`[${traceId}] Step 3: skipped (local data sufficient)`);
  }

  // ── Step 4: AI Response Generation ───────────────────────
  console.log(`[${traceId}] Step 4: AI response generation...`);
  const aiResult = await aiResponder.respond(routed, userInput, llmOverride);

  if (aiResult.success) {
    console.log(`[${traceId}] AI response: source=${aiResult.source} tokens=${JSON.stringify(aiResult.usage)}`);
  } else {
    console.log(`[${traceId}] AI failed: ${aiResult.error?.reason} — using raw formatting`);
  }

  // ── Step 5: Formatting ───────────────────────────────────
  console.log(`[${traceId}] Step 5: formatting...`);
  const formatted = formatter.format(aiResult, routed);

  // ── Assemble final payload ───────────────────────────────
  const latency = Date.now() - startTime;
  const finalPayload = {
    trace_id: traceId,
    success: true,
    markdown: formatted.markdown,
    visual_data: formatted.visual_data,
    metadata: {
      ...formatted.metadata,
      latency_ms: latency,
      jev_classification: jevResult.success ? jevResult.classification : null,
      jev_error: jevResult.success ? null : jevResult.error,
      jev_usage: jevResult.usage || {},
      route: routed.route,
      pokemon_names: routed.pokemon_names,
      fallback_reason: routed.fallback_reason || null,
      llm_error: formatted.metadata.llm_error || null,
    },
  };

  console.log(`[${traceId}] Workflow complete in ${latency}ms\n`);
  return finalPayload;
}

function shouldLogWebSearch(routed) {
  const rd = routed.retrieved_data;
  if (routed.route === 'location' && !rd?.location_data) return true;
  if (routed.route === 'identify' && !rd?.primary) return true;
  return false;
}

// ── HTTP Server ──────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', config.server.corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Parse once — every handler below works off pathname + query.
  const parsed = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsed.pathname;
  const query = parsed.searchParams;

  // ── API Routes ───────────────────────────────────────────
  if (pathname === '/api/chat' && req.method === 'POST') {
    return handleChat(req, res);
  }

  if (pathname === '/api/llm/test' && req.method === 'POST') {
    return handleLlmTest(req, res);
  }

  if (pathname === '/api/llm/config' && req.method === 'GET') {
    // Never expose a key here — only whether one is pre-configured server-side.
    return json(res, 200, {
      success: true,
      baseUrl: config.llm.baseUrl,
      model: config.llm.model,
      endpoint: config.llm.endpoint,
      hasServerKey: !!config.llm.apiKey,
    });
  }

  if (pathname === '/api/image-search' && req.method === 'POST') {
    return handleImageSearch(req, res);
  }

  if (pathname === '/api/card-search' && req.method === 'POST') {
    return handleCardSearch(req, res);
  }

  // Local card thumbnail mirror — /cards/{id}.png serves the cached low-res
  // card image so the matched-card display works fully offline.
  if (pathname.startsWith('/cards/') && req.method === 'GET') {
    return serveCardImage(pathname.slice('/cards/'.length), res);
  }

  if (pathname === '/api/compare' && req.method === 'POST') {
    return handleCompare(req, res);
  }

  if (pathname === '/api/compare' && req.method === 'GET') {
    const cmp = comparison.build(query.get('a') || '', query.get('b') || '');
    return json(res, 200, { success: cmp.ok, comparison: cmp, markdown: comparison.toMarkdown(cmp) });
  }

  if (pathname === '/api/search' && req.method === 'GET') {
    return handleSearch(query, res);
  }

  if (pathname.startsWith('/api/pokemon/') && req.method === 'GET') {
    return handlePokemon(decodeURIComponent(pathname.slice('/api/pokemon/'.length)), res);
  }

  if (pathname === '/api/battle/elite' && req.method === 'GET') {
    return handleBattleElite(res);
  }

  if (pathname === '/api/battle/new' && req.method === 'POST') {
    return handleBattleNew(req, res);
  }

  if (pathname === '/api/battle/turn' && req.method === 'POST') {
    return handleBattleTurn(req, res);
  }

  if (pathname === '/api/types' && req.method === 'GET') {
    const chart = dataset.getTypeChart();
    return json(res, 200, {
      success: true,
      types: Object.keys(chart.chart || {}).map((t) => ({
        en: t,
        cn: chart.type_names?.[t] || t,
        color: chart.type_colors?.[t] || '#A8A878',
      })),
      chart: chart.chart,
    });
  }

  if (pathname === '/api/game-data' && req.method === 'GET') {
    // 修改器 + 游戏页所需的对照表（道具/技能/性格/地图/特性）
    return json(res, 200, {
      success: true,
      items: dataset.getItems(),
      skills: dataset.getSkills(),
      natures: dataset.getNatures(),
      areas: dataset.getAreas(),
      species: dataset.getSpeciesCn(),
    });
  }

  if (pathname === '/api/scope' && req.method === 'GET') {
    return json(res, 200, {
      success: true,
      ...dataset.getStats(),
      generations: config.scope.generations,
      min_id: config.scope.minId,
      max_id: config.scope.maxId,
      fallback_game: config.scope.fallbackGame,
    });
  }

  if (pathname === '/api/health' && req.method === 'GET') {
    return json(res, 200, {
      status: 'ok',
      uptime: process.uptime(),
      dataset: dataset.getStats(),
      vector_rag: vectorRag.getInfo(),
      image: {
        library: imageProcessor.getLibrary().length,
        vision_enabled: config.vision.enabled === true,
        offline_enabled: config.vision.localEnabled !== false,
      },
      card: cardMatcher.getInfo(),
    });
  }

  if (pathname === '/api/stats' && req.method === 'GET') {
    return json(res, 200, {
      ...dataset.getStats(),
      vector_rag: vectorRag.getInfo(),
    });
  }

  // ── Local sprite mirror ──────────────────────────────────
  // /sprites/25.png — served from data/raw/sprites so the UI never needs
  // the network for artwork (index.json's own sprite field points at GitHub).
  if (pathname.startsWith('/sprites/') && req.method === 'GET') {
    return serveSprite(pathname.slice('/sprites/'.length), res);
  }

  // ── Static files ─────────────────────────────────────────
  return serveStatic(req, res);
});

// ── Helpers ──────────────────────────────────────────────────

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      // Guard against unbounded uploads (image payloads are base64, so allow
      // a generous cap: 12 MB of JSON ≈ 9 MB of original image).
      if (body.length > 12 * 1024 * 1024) {
        reject(new Error('payload_too_large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function serveSprite(file, res) {
  const no = (file.split('/').pop() || '').replace(/\.png$/i, '');
  const full = dataset.spriteFile(no);
  if (!full) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('sprite not found');
    return;
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(500);
      res.end('read error');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': data.length,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(data);
  });
}

/**
 * Serve a cached card thumbnail. The client requests /cards/{id}.png where
 * {id} is already sanitised ([\w-]); we re-sanitise defensively to rule out
 * any path traversal and never let the request escape data/cards/img/.
 */
function serveCardImage(file, res) {
  const base = path.join(config.server.dataDir, 'cards', 'img');
  const name = decodeURIComponent(file).replace(/\.png$/i, '').replace(/[^\w-]/g, '_');
  const full = path.join(base, `${name}.png`);
  if (!full.startsWith(base)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('card image not cached');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': data.length,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(data);
  });
}

// ── Search handler (candidate lookup for the compare slots) ──

function handleSearch(query, res) {
  const q = (query.get('q') || '').trim();
  const limit = Math.min(30, Math.max(1, parseInt(query.get('limit') || '10', 10) || 10));
  if (!q) return json(res, 200, { success: true, query: q, count: 0, results: [] });

  const merged = new Map();
  for (const m of dataset.fuzzySearch(q, limit)) {
    merged.set(m.no, {
      no: m.no, name: m.name, enName: m.enName, jpName: m.jpName,
      genus: m.genus, types: m.types, typeNames: m.typeNames,
      color: m.color, colorCn: m.colorCn, total: m.total,
      sprite: dataset.spriteUrl(m),
      in_scope: parseInt(m.no, 10) <= config.scope.maxId,
      score: m._match_score, source: 'fuzzy',
    });
  }
  for (const m of vectorRag.search(q, limit)) {
    if (merged.has(m.no)) continue;
    merged.set(m.no, {
      no: m.no, name: m.name, enName: m.enName, jpName: m.jpName,
      genus: m.genus, types: m.types, typeNames: m.typeNames,
      color: m.color, colorCn: m.colorCn, total: m.total,
      sprite: dataset.spriteUrl(m),
      in_scope: parseInt(m.no, 10) <= config.scope.maxId,
      score: m._rag_score, source: 'semantic',
    });
  }

  const results = [...merged.values()]
    .sort((a, b) => {
      // Deterministic channel priority: exact-ish fuzzy hits beat semantic ones.
      if (a.source !== b.source) return a.source === 'fuzzy' ? -1 : 1;
      return (b.score || 0) - (a.score || 0);
    })
    .slice(0, limit);

  return json(res, 200, { success: true, query: q, count: results.length, results });
}

// ── Pokémon detail handler ──────────────────────────────────

function handlePokemon(rawId, res) {
  const id = String(rawId || '').trim();
  if (!id) return json(res, 400, { success: false, error: 'missing_id' });

  // Exact resolution first; fuzzy only above a confidence floor so that a
  // nonsense slug 404s instead of silently returning a bigram neighbour.
  let p = dataset.findPokemon(id);
  if (!p) {
    const fuzzy = dataset.fuzzySearch(id, 1)[0];
    if (fuzzy && fuzzy._match_score >= 0.7) p = fuzzy;
  }
  if (!p) return json(res, 404, { success: false, error: 'not_found', query: id });

  const scope = dataset.resolveScope(p.name);
  const moves = dataset.getMovesFor(p) || null;
  const location = dataset.getLocation(p.name) || null;
  const defence = dataset.defenceProfileOf(p);

  return json(res, 200, {
    success: true,
    in_scope: scope.in_scope,
    scope_note: scope.in_scope ? null
      : `No.${p.no} 属于第 ${scope.generation} 世代，超出本系统支持范围（仅支持 ${config.scope.generations}）。`,
    pokemon: {
      ...p,
      sprite: dataset.spriteUrl(p),
    },
    defence_profile: defence,
    moves: moves ? { version_group: moves.version_group, count: (moves.moves || []).length, list: enrichMoves(moves.moves || []) } : null,
    move_count: moves ? (moves.moves || []).length : 0,
    location,
  });
}

/**
 * Attach move type / category / type_cn from move_meta.json to each move, so
 * the front-end move picker can show colour-coded, power-annotated choices.
 * move_meta is the single source of truth (shared with the battle engine).
 */
function enrichMoves(moves) {
  const meta = battleEngine.moveMeta();
  return moves.map((m) => {
    const info = meta[m.name] || {};
    return {
      ...m,
      type: info.type || 'normal',
      type_cn: info.type_cn || '一般',
      category: info.category || 'physical',
    };
  });
}

// ── Battle handlers ─────────────────────────────────────────

// In-memory battle sessions keyed by a session id.
const battleSessions = new Map();

function handleBattleElite(res) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(config.server.dataDir, 'eliteFour.json'), 'utf8'));
  } catch (err) {
    return json(res, 500, { success: false, error: 'eliteFour.json 不可用: ' + err.message });
  }
  // Expand each champion's team with resolved names/type/sprites for the UI.
  const champions = (doc.champions || []).map((c) => ({
    ...c,
    team: (c.team || []).map((m) => {
      const p = dataset.findPokemon(m.no);
      return {
        ...m,
        name: p?.name || m.no,
        typeNames: p?.typeNames || [],
        types: p?.types || [],
        sprite: dataset.spriteUrl(p),
        total: p?.total,
      };
    }),
  }));
  return json(res, 200, { success: true, meta: doc.meta, champions });
}

async function handleBattleNew(req, res) {
  try {
    const body = await readBody(req);
    const data = JSON.parse(body || '{}');

    // Player team: array of { name|no, level?, moves? } — resolves via dataset.
    const playerTeam = Array.isArray(data.team) ? data.team : [];
    if (!playerTeam.length) {
      return json(res, 400, { success: false, error: '请先选择你的对战阵容（1-6只）' });
    }

    // Enemy team: either a champion id ("sidney") to auto-load, or an explicit
    // array of { no|name, level, moves }.
    let enemyTeam = [];
    let champion = null;
    if (data.champion_id) {
      const doc = JSON.parse(fs.readFileSync(path.join(config.server.dataDir, 'eliteFour.json'), 'utf8'));
      champion = (doc.champions || []).find((c) => c.id === data.champion_id) || null;
      if (!champion) return json(res, 404, { success: false, error: '未知的天王/冠军: ' + data.champion_id });
      enemyTeam = champion.team;
    } else if (Array.isArray(data.enemy_team) && data.enemy_team.length) {
      enemyTeam = data.enemy_team;
    } else {
      return json(res, 400, { success: false, error: '缺少对手：请指定 champion_id 或 enemy_team' });
    }

    const seed = data.seed == null ? (Date.now() & 0xffffffff) : data.seed;
    const battle = battleEngine.createBattle(playerTeam, enemyTeam, seed);
    if (!battle.ok) return json(res, 400, { success: false, error: battle.error });

    const sessionId = `battle_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    battleSessions.set(sessionId, battle);

    return json(res, 200, {
      success: true,
      session_id: sessionId,
      seed,
      champion: champion ? { id: champion.id, name: champion.name, title: champion.title, type: champion.type } : null,
      state: battleEngine.snapshot(battle),
    });
  } catch (err) {
    return json(res, 500, { success: false, error: err.message });
  }
}

async function handleBattleTurn(req, res) {
  try {
    const body = await readBody(req);
    const data = JSON.parse(body || '{}');
    const battle = battleSessions.get(data.session_id);
    if (!battle) return json(res, 404, { success: false, error: '对战会话不存在或已过期' });

    if (battle.over) {
      return json(res, 200, { success: true, over: true, winner: battle.winner, state: battleEngine.snapshot(battle) });
    }

    const turn = battleEngine.stepTurn(battle, data.move || null);
    if (!turn) return json(res, 400, { success: false, error: '无法执行回合' });

    return json(res, 200, {
      success: true,
      over: battle.over,
      winner: battle.winner,
      turn,
      state: battleEngine.snapshot(battle),
    });
  } catch (err) {
    return json(res, 500, { success: false, error: err.message });
  }
}

// ── Compare handler ─────────────────────────────────────────

async function handleCompare(req, res) {
  try {
    const body = await readBody(req);
    const data = JSON.parse(body || '{}');
    const cmp = comparison.build(data.a ?? data.pokemon_a ?? '', data.b ?? data.pokemon_b ?? '');
    return json(res, 200, {
      success: cmp.ok,
      comparison: cmp,
      markdown: comparison.toMarkdown(cmp),
      error: cmp.ok ? null : cmp.error,
    });
  } catch (err) {
    return json(res, 500, { success: false, error: err.message });
  }
}

// ── Chat handler ─────────────────────────────────────────────

/**
 * Extract per-request LLM credentials from a request body. The user's
 * DeepSeek key arrives from the browser (stored in localStorage) and is used
 * only for this one call — never persisted on the server.
 */
function llmOverrideFrom(data) {
  const override = {};
  const key = (data.api_key || '').trim();
  if (key) override.apiKey = key;
  const base = (data.api_base || '').trim();
  if (base) override.baseUrl = base;
  const model = (data.api_model || '').trim();
  if (model) override.model = model;
  // JEV / TypeSafe classification key (user-supplied, like DeepSeek).
  const jevKey = (data.jev_api_key || '').trim();
  if (jevKey) override.jevApiKey = jevKey;
  // Vision LLM key (legacy sprite recognition tier; optional).
  const visionKey = (data.vision_api_key || '').trim();
  if (visionKey) override.visionApiKey = visionKey;
  return override;
}

async function handleLlmTest(req, res) {
  try {
    const body = await readBody(req);
    const data = JSON.parse(body || '{}');
    const result = await aiResponder.testConnection(llmOverrideFrom(data));
    return json(res, 200, { success: result.success, ...result });
  } catch (err) {
    return json(res, 500, { success: false, reason: 'internal', message: err.message });
  }
}

async function handleChat(req, res) {
  try {
    const body = await readBody(req);
    const data = JSON.parse(body || '{}');
    const userInput = (data.message || '').trim();

    if (!userInput) {
      return json(res, 400, { success: false, error: 'Empty message' });
    }

    const result = await executeWorkflow(userInput, llmOverrideFrom(data));
    return json(res, 200, result);
  } catch (err) {
    console.error('Chat handler error:', err);
    return json(res, 500, {
      success: false,
      error: err.message,
      markdown: '系统内部错误，请稍后再试。',
      visual_data: { sprite: null, pokemon: null },
    });
  }
}

// ── Image search handler ─────────────────────────────────────

/**
 * Card recognition handler. Unlike /api/image-search (sprite → species via a
 * tiered AI pipeline), this is pure dataset search + matching: the uploaded
 * card image is fingerprinted locally and compared against the offline
 * TheFusion21/PokemonCards library. No AI, no recognition API, no key.
 */
async function handleCardSearch(req, res) {
  try {
    const body = await readBody(req);
    const data = JSON.parse(body || '{}');
    const { image } = data;

    if (!image) {
      return json(res, 400, { success: false, error: 'No image data' });
    }

    const traceId = `card_${Date.now()}`;
    const buf = Buffer.from(image, 'base64');
    console.log(`\n[${traceId}] Card search started (${Math.round(image.length / 1024)}KB base64)`);

    if (!buf.length) {
      return json(res, 400, { success: false, error: 'Empty image payload' });
    }

    const result = cardMatcher.matchCard(buf);

    if (result.success) {
      console.log(`[${traceId}] top=${result.matches[0]?.name} (${result.matches[0]?.set_name}) score=${result.meta.top_score} in ${result.meta.elapsed_ms}ms`);
    } else {
      console.log(`[${traceId}] no match: ${result.error?.reason}`);
    }

    return json(res, 200, result);
  } catch (err) {
    console.error('Card search error:', err);
    return json(res, 500, { success: false, error: err.message });
  }
}

async function handleImageSearch(req, res) {
  try {
    const body = await readBody(req);
    const data = JSON.parse(body || '{}');
    const { image, mimeType } = data;

    if (!image) {
      return json(res, 400, { success: false, error: 'No image data' });
    }

    const traceId = `img_${Date.now()}`;
    console.log(`\n[${traceId}] Image search started (${Math.round(image.length / 1024)}KB base64)`);

    // Per-request DeepSeek credentials from the client (localStorage), so the
    // LLM-confirmation tier can weigh the local matcher's candidates.
    const llmOverride = llmOverrideFrom(data);
    const result = await imageProcessor.identifyFromImage(image, mimeType || 'image/png', llmOverride);

    if (result.success) {
      console.log(`[${traceId}] tier=${result.tier} top=${result.matches[0]?.name} score=${result.confidence}`);
    } else {
      console.log(`[${traceId}] all tiers failed: ${(result.attempts || []).map((a) => a.reason).join(', ')}`);
    }

    const formatted = imageProcessor.formatImageResponse(result);

    return json(res, 200, {
      success: result.success,
      markdown: formatted.markdown,
      visual_data: formatted.visual_data,
      metadata: formatted.metadata,
    });
  } catch (err) {
    console.error('Image search error:', err);
    return json(res, 500, {
      success: false,
      error: err.message,
      markdown: '图片处理内部错误，请稍后再试。',
      visual_data: { sprite: null, pokemon: null },
    });
  }
}

// ── Static file server ───────────────────────────────────────

function serveStatic(req, res) {
  let filePath = req.url === '/' ? '/index.html' : req.url;

  // 去掉 query/hash，兼容 /game/?anchor=xxx
  const urlPath = filePath.split('?')[0].split('#')[0];
  filePath = urlPath.endsWith('/') ? urlPath + 'index.html' : urlPath;
  filePath = path.join(PUBLIC_DIR, filePath);

  // Prevent path traversal
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  // 模拟器页面需要跨域隔离才能启用 SharedArrayBuffer（mGBA 多线程）
  const isGame = urlPath.startsWith('/game/');
  const isolateHeaders = isGame
    ? {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
      }
    : {};

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain', ...isolateHeaders });
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': isGame ? 'no-cache' : 'public, max-age=3600',
      ...isolateHeaders,
    });
    res.end(data);
  });
}

// ── Start ────────────────────────────────────────────────────

// Bind 0.0.0.0 so the reverse proxy in the cloud sandbox can reach the
// service (required by the publishing platform). PORT comes from the env.
server.listen(PORT, '0.0.0.0', () => {
  const stats = dataset.getStats();
  console.log('═══════════════════════════════════════════════');
  console.log('  Pokedex Local Workflow Engine v2.3');
  console.log('═══════════════════════════════════════════════');
  console.log(`  Server:    http://localhost:${PORT}`);
  console.log(`  Dataset:   ${stats.total_pokemon} Pokemon | ${stats.aliases_count} aliases | ${stats.types_count} types | ${stats.locations_count} locations`);
  console.log(`  Scope:     ${stats.scope}`);
  console.log(`  JEV:       ${config.jev.endpoint} (model: ${config.jev.model})`);
  console.log(`  LLM:       ${config.llm.baseUrl} (model: ${config.llm.model})`);
  console.log(`  WebSearch: ${config.webSearch.enabled ? 'enabled' : 'disabled'}`);
  console.log(`  VectorRAG: BM25 + RRI dense vectors (built on first query)`);
  console.log(`  Image:     vision tier ${config.vision.enabled ? 'ON' : 'OFF'} / offline perceiver ${config.vision.localEnabled !== false ? 'ON' : 'OFF'}`);
  console.log('  ── Endpoints ────────────────────────────────');
  console.log('  POST /api/chat              full workflow');
  console.log('  POST /api/image-search      image → Pokémon (tiered)');
  console.log('  POST /api/card-search       card image → top card + 3 runners-up (local, no AI)');
  console.log('  GET  /cards/{id}.png        cached card thumbnail mirror');
  console.log('  GET  /api/pokemon/:id       name / alias / number');
  console.log('  GET  /api/search?q=         candidate lookup');
  console.log('  GET|POST /api/compare       A vs B analysis');
  console.log('  GET  /api/types             type chart + labels');
  console.log('  GET  /api/scope             coverage report');
  console.log('  GET  /sprites/25.png        mirrored artwork');
  console.log('═══════════════════════════════════════════════\n');
});
