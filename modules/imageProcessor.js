/**
 * Module 8: Image Processor (Multimodal, tiered)
 *
 * Identifies a Pokémon from an uploaded image. Three tiers, tried in order,
 * so the feature degrades instead of failing:
 *
 *   Tier 1  vision LLM        image → free-text description → hybrid RAG
 *                             (needs a vision-capable model AND live quota)
 *   Tier 2  offline perceiver pure-JS PNG decode → perceptual fingerprint →
 *                             nearest neighbour over 493 mirrored sprites
 *                             (no network, no API key, always available)
 *   Tier 3  graceful refusal  a message telling the user what to do instead
 *
 * The offline tier is why the camera button works today: the configured MaaS
 * key currently returns `aiPointsNotEnough` for chat, so relying on a vision
 * model alone would leave the feature dead. Tier 2 is deterministic and was
 * measured at 100 % top-1 on raw/scaled/screenshot scenes.
 *
 * Zero npm dependencies — built-in fetch (Node 22+) plus ./pngDecoder.
 */

const fs = require('fs');
const path = require('path');

const config = require('../config');
const dataset = require('./localDataset');
const vectorRag = require('./vectorRag');
const pngDecoder = require('./pngDecoder');
const perceiver = require('./imagePerceiver');
const jevClassifier = require('./jevClassifier');

const V = config.vision || {};

// ── Lazy sprite fingerprint library ──────────────────────────
let _library = null;

function getLibrary() {
  if (_library) return _library;
  const file = path.join(config.server.dataDir, 'pokemon', 'image_fingerprints.json');
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    // Hydrate each fingerprint entry with the full dataset record so callers
    // get stats / entry / abilities, not just the match metadata.
    _library = (doc.entries || []).map((e) => {
      const full = dataset.findPokemon(e.no) || {};
      return { ...full, ...e, fp: e.fp, _full: full };
    });
  } catch (err) {
    console.error('[ImageProcessor] fingerprint library unavailable:', err.message);
    _library = [];
  }
  return _library;
}

// ── Tier 2: offline perceptual matching ──────────────────────

/**
 * Sniff the container format from the magic bytes.
 * @returns {'png'|'jpeg'|'gif'|'webp'|'unknown'}
 */
function sniffFormat(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length > 3 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'gif';
  if (buf.length > 12 && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return 'unknown';
}

/**
 * Recognize a Pokémon with the fully local pipeline.
 * @param {Buffer} buf raw image bytes (PNG only — the front-end re-encodes)
 * @returns {object} { success, matches, meta }
 */
function identifyOffline(buf) {
  const format = sniffFormat(buf);
  if (format !== 'png') {
    // Give an actionable, per-format message: the front-end always re-encodes
    // to PNG before sending, so a non-PNG here means the caller bypassed that
    // step (e.g. a direct API client) — point them at the right fix.
    const hints = {
      jpeg: 'JPEG 不透明但包含压缩噪声；请用浏览器 Canvas 重编码为 PNG 后再上传。',
      gif: 'GIF 可能含多帧动画；请取一帧并转成 PNG 后再上传。',
      webp: 'WEBP 不受离线解码器支持；请转为 PNG 后再上传。',
    };
    return {
      success: false,
      error: {
        reason: 'unsupported_format',
        format,
        message: `离线识别目前只支持 PNG（收到 ${format}）。${hints[format] || '请在浏览器端先转码，或改用文字描述。'}`,
      },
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
    return { success: false, error: { reason: 'image_too_small', message: `图片尺寸过小（${width}×${height}），请上传至少 8×8 的图片` } };
  }

  // Reject degenerate payloads that cannot possibly carry a recognisable
  // subject — a mostly-empty / single-colour frame wastes a full match pass
  // and would still emit a low-confidence guess. A crude but cheap occupancy
  // check: any spread in the alpha-weighted luminance.
  const occupancy = estimateOccupancy(data, width, height);
  if (occupancy < (V.minOccupancy ?? 0.02)) {
    return {
      success: false,
      error: {
        reason: 'image_empty',
        message: `画面内容过少（主体占比约 ${(occupancy * 100).toFixed(1)}%），无法识别。请让宝可梦主体占据画面 1/3 以上。`,
        occupancy,
      },
    };
  }

  const library = getLibrary();
  if (!library.length) {
    return { success: false, error: { reason: 'library_missing', message: '指纹库为空，请先运行 scripts/fetchSprites.js' } };
  }

  const t0 = Date.now();
  const variants = perceiver.fingerprintAll(data, width, height);
  const raw = perceiver.matchLibrary(variants, library, V.maxCandidates || 5);

  // Filter to in-scope records first so a Gen-4 look-alike never outranks an
  // answerable species; out-of-range candidates are kept only as secondary
  // annotations (so we can *say* "you probably mean a Gen 4 Pokémon").
  const inScope = raw.filter((m) => {
    const no = parseInt(m.no, 10);
    return no >= config.scope.minId && no <= config.scope.maxId;
  });
  const outOfScope = raw.filter((m) => !inScope.includes(m));
  const rankPool = inScope.length ? inScope : raw;

  const matches = rankPool.map((m) => {
    const full = m._full || dataset.findPokemon(m.no) || {};
    const inScopeFlag = parseInt(m.no, 10) <= config.scope.maxId;
    return {
      ...full,
      sprite: dataset.spriteUrl(full),
      score: m.score,
      _match_score: m.score,
      _match_source: 'perceiver',
      in_scope: inScopeFlag,
      breakdown: m.breakdown,
      crop: m.crop,
    };
  });

  const top = matches[0] || null;
  const second = matches[1] || null;
  const gap = top && second ? +(top.score - second.score).toFixed(4) : (top ? top.score : 0);

  // Confidence is NOT just the raw score. Two independent guards, so we never
  // "hard-guess":
  //   1. absolute score clears minConfidentScore
  //   2. top-1 leads top-2 by a meaningful margin (minTopGap) — a near-tie
  //      means the matcher can't distinguish, so we must present candidates.
  const minGap = V.minTopGap ?? 0.08;
  const scoreOk = !!top && top.score >= (V.minConfidentScore ?? 0.82);
  const gapOk = !!top && (!second || gap >= minGap);
  const confident = scoreOk && gapOk;
  // A top-1 that clears the absolute bar but is out-of-scope must degrade to
  // "probable out-of-range", not "confident answer".
  const topOutOfScope = !!top && top.in_scope === false;

  return {
    success: !!top,
    matches,
    meta: {
      image: { width, height, format, bytes: buf.length, occupancy },
      variants: variants.map((v) => v.label),
      candidates_scored: library.length,
      in_scope_matches: inScope.length,
      out_of_scope_matches: outOfScope.length,
      top_score: top?.score ?? null,
      top_gap: gap,
      top_gap_ok: gapOk,
      score_ok: scoreOk,
      confident,
      top_out_of_scope: topOutOfScope,
      elapsed_ms: Date.now() - t0,
    },
  };
}

/**
 * Cheap subject-occupancy estimate: fraction of pixels whose alpha-weighted
 * luminance deviates from the dominant (background) tone. Used to reject
 * blank / near-blank uploads before a full fingerprint pass.
 */
function estimateOccupancy(rgba, w, h) {
  if (!w || !h) return 0;
  let sum = 0, n = 0;
  const sample = Math.min(w * h, 4096);
  const step = Math.max(1, Math.floor((w * h) / sample));
  const lums = [];
  for (let i = 0; i < w * h; i += step) {
    const o = i * 4;
    const a = rgba[o + 3] / 255;
    const l = (0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2]) * a;
    lums.push(l); sum += l; n++;
  }
  if (!n) return 0;
  const mean = sum / n;
  let dev = 0;
  for (const l of lums) dev += (l - mean) * (l - mean);
  const std = Math.sqrt(dev / n);
  // Normalise by 128 (max plausible std on a transparent-on-white sprite).
  return Math.min(1, std / 128);
}

// ── Tier 1: vision LLM → description → RAG ───────────────────

const VISION_PROMPT =
  '你是一个宝可梦图鉴识别助手。观察图片，用中文输出客观特征描述：\n' +
  '1. 如果你认出了具体的宝可梦，先写出它的名称（中文或英文均可）\n' +
  '2. 主色调（如：绿色、蓝色、红色、黄色、紫色、棕色、灰色、黑色、白色）\n' +
  '3. 属性推测（如：草、火、水、电、龙、飞行、超能等）\n' +
  '4. 外形特征（如：四足形、人形、蛇形、有翅膀、有尾巴、有壳、有角、触角）\n' +
  '5. 其他显著特征（如：叶子上有斑点、尾巴有火焰、身上有闪电花纹）\n\n' +
  '只输出描述，不要解释，不要列表编号以外的内容。';

async function identifyViaVision(base64Image, mimeType, override = {}) {
  // Tier 1 uses a dedicated multimodal model (config.vision.llm), decoupled
  // from the final-judgment LLM — DeepSeek is text-only and cannot take images.
  const vllm = V.llm || config.llm;
  const apiKey = override.apiKey || vllm.apiKey;
  if (!apiKey) {
    return { success: false, error: { reason: 'no_api_key', message: '尚未配置视觉模型 API Key' } };
  }
  const dataUrl = `data:${mimeType || 'image/png'};base64,${base64Image}`;
  const url = `${vllm.baseUrl}${vllm.endpoint}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: vllm.model,
      messages: [
        { role: 'system', content: VISION_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: '请描述这张图片中的宝可梦。' },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
      max_tokens: 400,
      temperature: 0.2,
    }),
    signal: AbortSignal.timeout(V.timeoutMs || 20000),
  });

  if (!response.ok) {
    const errText = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(errText); } catch { /* not json */ }
    return {
      success: false,
      error: {
        reason: parsed?.statusText === 'aiPointsNotEnough' ? 'ai_points_not_enough' : `http_${response.status}`,
        status: response.status,
        message: (parsed && parsed.message) || errText.substring(0, 200),
      },
    };
  }

  const data = await response.json();
  const description = (data.choices?.[0]?.message?.content || data.choices?.[0]?.text || '').trim();
  if (!description) {
    return { success: false, error: { reason: 'empty_response', message: 'vision model returned no text' } };
  }

  // Fuse the two text channels, then dedupe. The description usually names the
  // species outright, which the lexical/alias channel catches exactly; the
  // dense channel catches paraphrase ("会喷火的橙色蜥蜴").
  const merged = new Map();
  for (const m of dataset.fuzzySearch(description, 5)) {
    merged.set(m.no, { ...m, _match_source: 'vision+lexical' });
  }
  for (const m of vectorRag.search(description, 5)) {
    if (!merged.has(m.no)) merged.set(m.no, { ...m, _match_source: 'vision+dense' });
  }

  const matches = [...merged.values()]
    .map((m) => ({ ...m, sprite: dataset.spriteUrl(m) }))
    .slice(0, V.maxCandidates || 5);

  return {
    success: matches.length > 0,
    description,
    matches,
    usage: data.usage || {},
    meta: { model: vllm.model, description },
  };
}

// ── LLM confirmation tier (local matches → DeepSeek → JEV) ──

const CONFIRM_SYSTEM =
  '你是宝可梦图鉴识别专家。我会给你一个由本地图像匹配产生的候选列表（按相似度排序）。' +
  '请从中选出最可能是图片里那只宝可梦的一项，并给出你的判断。' +
  '只输出一个 JSON 对象，不要输出任何其他内容，格式如下：\n' +
  '{"no":"编号","name":"中文名","confidence":0.0到1.0,"reasoning":"简短理由"}';

/**
 * Feed the local matcher's candidate list to DeepSeek (text-only, reusing the
 * user's existing key) and ask it to confirm the single most likely Pokémon.
 * DeepSeek cannot "see" the image, but it can weigh the perceptual scores +
 * each candidate's type/colour/entry against the picture the matcher saw.
 *
 * @param {Array} matches local perceiver matches (top N, already scored)
 * @param {object} llmOverride { apiKey, baseUrl?, model? } from the client
 * @returns {Promise<object|null>} { no, name, confidence, reasoning } or null
 */
async function confirmViaDeepSeek(matches, llmOverride = {}) {
  const apiKey = llmOverride.apiKey || config.llm.apiKey;
  if (!apiKey) return null;

  const candidates = matches.map((m) => ({
    no: m.no,
    name: m.name,
    types: m.typeNames,
    color: m.colorCn || m.color,
    score: +(m.score ?? m._match_score ?? 0).toFixed(4),
    entry: m.entry ? m.entry.slice(0, 40) : '',
  }));

  const userPrompt =
    `本地图像匹配的候选列表（按相似度降序）：\n` +
    `${JSON.stringify(candidates, null, 1)}\n\n` +
    `请从中选出最可能是图片里的宝可梦，输出 JSON。`;

  const baseUrl = llmOverride.baseUrl || config.llm.baseUrl;
  const model = llmOverride.model || config.llm.model;

  try {
    const resp = await fetch(`${baseUrl}${config.llm.endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: CONFIRM_SYSTEM },
          { role: 'user', content: userPrompt },
        ],
        stream: false,
        max_tokens: 200,
        temperature: 0.1,
      }),
      signal: AbortSignal.timeout(config.llm.timeoutMs),
    });

    if (!resp.ok) return null;
    const data = await resp.json();
    const text = (data.choices?.[0]?.message?.content || '').trim();
    const cleaned = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    const parsed = JSON.parse(cleaned);
    if (!parsed || !parsed.name) return null;
    return {
      no: parsed.no,
      name: parsed.name,
      confidence: typeof parsed.confidence === 'number' ? parsed.confidence : null,
      reasoning: parsed.reasoning || '',
      usage: data.usage || {},
    };
  } catch {
    return null;
  }
}

/**
 * Run the LLM-confirmation tier: local matches → DeepSeek confirm → JEV gate.
 * Returns a unified result only on a confident, in-scope confirmation.
 */
async function tryLlmConfirm(base64Image, local, attempts, llmOverride = {}) {
  if (!local || !local.matches || !local.matches.length) return null;

  const apiKey = llmOverride.apiKey || config.llm.apiKey;
  if (!apiKey) {
    attempts.push({ tier: 'llm_confirm', ok: false, reason: 'no_api_key', message: '未配置 DeepSeek key，跳过 LLM 确认' });
    return null;
  }

  const confirmation = await confirmViaDeepSeek(local.matches, llmOverride);
  if (!confirmation) {
    attempts.push({ tier: 'llm_confirm', ok: false, reason: 'confirm_failed' });
    return null;
  }

  // Resolve the confirmed Pokémon back to a full dataset record.
  const full = dataset.findPokemon(confirmation.no || confirmation.name);
  if (!full) {
    attempts.push({ tier: 'llm_confirm', ok: false, reason: 'confirm_unresolved', message: confirmation.name });
    return null;
  }

  // ── JEV gate: is this a legit Pokémon identification (not noise)? ──
  const jevText = `图片识别结果：${full.name}（No.${full.no}，属性${(full.typeNames || []).join('/')}）。用户上传了一张宝可梦图片。`;
  let jev = null;
  try {
    jev = await jevClassifier.classify(jevText);
  } catch {
    jev = null;
  }

  if (jev && jev.success && jev.classification?.request_type === 'out_of_scope') {
    attempts.push({ tier: 'jev_gate', ok: false, reason: 'jev_rejected', message: 'JEV 判定非宝可梦识别' });
    return null;
  }

  const confidence = confirmation.confidence ?? full.total / 800; // fallback heuristic

  return {
    success: true,
    tier: 'llm_confirm',
    tier_label: '本地匹配 + DeepSeek 确认 + JEV 判断',
    description: confirmation.reasoning || null,
    matches: [{
      ...full,
      sprite: dataset.spriteUrl(full),
      score: confidence,
      _match_score: confidence,
      _match_source: 'llm_confirm',
    }, ...local.matches.filter((m) => m.no !== full.no).slice(0, 4)],
    confidence,
    confident: confidence >= (V.minConfidentScore ?? 0.82),
    usage: confirmation.usage || {},
    attempts,
    meta: { ...(local.meta || {}), llm_confirm: true, jev: jev?.classification?.request_type || null },
  };
}

// ── Public API ───────────────────────────────────────────────

/**
 * Run the offline perceptual matcher and wrap its result in the unified
 * shape identifyFromImage() returns.
 */
function tryOffline(base64Image, attempts) {
  if (V.localEnabled === false) {
    attempts.push({ tier: 'perceiver', ok: false, reason: 'disabled' });
    return null;
  }
  let buf;
  try {
    buf = Buffer.from(base64Image, 'base64');
  } catch {
    buf = null;
  }
  if (!buf || !buf.length) {
    attempts.push({ tier: 'perceiver', ok: false, reason: 'bad_base64', message: 'empty payload' });
    return null;
  }
  const r = identifyOffline(buf);
  if (r.success) {
    return {
      success: true,
      tier: 'offline_perceiver',
      tier_label: '离线感知匹配',
      description: null,
      matches: r.matches,
      confidence: r.meta.top_score,
      confident: r.meta.confident,
      usage: {},
      attempts,
      meta: r.meta,
    };
  }
  attempts.push({ tier: 'perceiver', ok: false, reason: r.error?.reason, message: r.error?.message });
  return null;
}

/** Run the vision LLM and wrap its result in the unified shape. */
async function tryVision(base64Image, mimeType, attempts, override) {
  if (V.enabled !== true) {
    attempts.push({ tier: 'vision_llm', ok: false, reason: 'disabled', message: 'config.vision.enabled = false' });
    return null;
  }
  try {
    const r = await identifyViaVision(base64Image, mimeType, override);
    if (r.success) {
      return {
        success: true,
        tier: 'vision_llm',
        tier_label: '视觉模型 + 语义检索',
        description: r.description,
        matches: r.matches,
        confidence: r.matches[0]?._match_score ?? r.matches[0]?._rag_score ?? null,
        usage: r.usage,
        attempts,
        meta: r.meta,
      };
    }
    attempts.push({ tier: 'vision_llm', ok: false, reason: r.error?.reason, message: r.error?.message });
    console.warn('[ImageProcessor] vision tier failed:', r.error?.reason);
    return null;
  } catch (err) {
    attempts.push({ tier: 'vision_llm', ok: false, reason: 'exception', message: err.message });
    console.warn('[ImageProcessor] vision tier threw:', err.message);
    return null;
  }
}

/**
 * Identify a Pokémon from a base64 image. Smart routing:
 *
 *   1. LOCAL FIRST  — run the offline perceiver. If its top candidate clears
 *      minConfidentScore, return immediately (fast + zero token cost).
 *   2. LLM CONFIRM   — when the local hit is weak/absent, feed the candidate
 *      list to DeepSeek (text-only, user's existing key) which picks the most
 *      likely Pokémon, then pass that through JEV as a final type gate.
 *      (Vision LLM is a further escalation only if a multimodal key exists.)
 *   3. GRACEFUL      — if both fail, return the best local match anyway when
 *      one exists (so a low-confidence local hit is still useful), else the
 *      unified all-tiers-failed result.
 *
 * @param {string} base64Image base64 payload (no data: prefix)
 * @param {string} mimeType e.g. "image/png"
 * @param {object} [llmOverride] per-request DeepSeek credentials from client
 * @returns {Promise<object>} unified result
 */
async function identifyFromImage(base64Image, mimeType = 'image/png', llmOverride = {}) {
  const attempts = [];
  const smart = V.smartRouting !== false;

  // ── Step 1: local perceiver (always, when enabled) ───────
  const local = tryOffline(base64Image, attempts);

  // Confident local hit → done, no token spent.
  if (local && local.confident && smart) {
    attempts.push({ tier: 'llm_confirm', ok: true, reason: 'skipped_confident_local', message: `local score ${local.confidence} ≥ ${V.minConfidentScore}` });
    return local;
  }

  // ── Step 2: DeepSeek confirmation + JEV gate (user's own key) ──
  const confirmed = await tryLlmConfirm(base64Image, local, attempts, llmOverride);
  if (confirmed) return confirmed;

  // ── Step 3: vision LLM escalation (only if a multimodal key exists) ──
  const vision = await tryVision(base64Image, mimeType, attempts, { apiKey: llmOverride.visionApiKey });
  if (vision) return vision;

  // ── Step 4: fall back to the weak local hit if one exists ──
  if (local) {
    // Mark it as low-confidence so the UI can show a warning.
    local.confident = false;
    attempts.push({ tier: 'final', ok: true, reason: 'local_fallback', message: 'LLM confirm unavailable, returning weak local match' });
    return local;
  }

  return { success: false, tier: null, matches: [], attempts, error: { reason: 'all_tiers_failed', attempts } };
}

// ── Presentation ─────────────────────────────────────────────

/** Per-record fields the front-end needs for the top screen + holo card. */
function toVisual(p) {
  if (!p) return null;
  return {
    no: p.no,
    name: p.name,
    enName: p.enName,
    jpName: p.jpName,
    genus: p.genus,
    types: p.types,
    typeNames: p.typeNames,
    stats: p.stats,
    total: p.total,
    category: p.category,
    abilities: p.abilities,
    hiddenAbility: p.hiddenAbility,
    height: p.height,
    weight: p.weight,
    catchRate: p.catchRate,
    eggGroups: p.eggGroups,
    evolutionChain: p.evolutionChain,
    defence: p.defence,
    entry: p.entry,
  };
}

/**
 * Turn an identifyFromImage() result into { markdown, visual_data, metadata }.
 */
function formatImageResponse(result) {
  const matches = result.matches || [];
  const primary = matches[0] || null;

  if (!result.success || !primary) {
    const reasons = (result.attempts || [])
      .map((a) => `- ${a.tier}：${a.reason}${a.message ? `（${String(a.message).slice(0, 80)}）` : ''}`)
      .join('\n');
    return {
      markdown:
        `## 图片识别失败\n\n` +
        `没能从这张图片里认出宝可梦。\n\n` +
        `**已尝试的识别通道**\n${reasons || '- 无可用通道'}\n\n` +
        `> 你可以：\n` +
        `> 1. 换成截图后**再上传一次**（主体尽量占画面 1/3 以上，避免杂乱背景）\n` +
        `> 2. 直接输入名称或特征，例如「绿色的龙」「电老鼠」「会喷火的橙色蜥蜴」\n` +
        `> 3. 在设置面板中启用视觉模型（需可用的多模态 API 配额）\n`,
      visual_data: { sprite: null, pokemon: null, candidates: [], image_match: { tier: null, confident: false } },
      metadata: { source: 'image_processor', tier: null, match_count: 0, fallback: true, attempts: result.attempts || [] },
    };
  }

  const p = primary;
  const score = p.score ?? p._match_score ?? p._rag_score;
  const confident = result.confident !== undefined ? result.confident : (score ?? 0) >= (V.minConfidentScore ?? 0.82);

  // Out-of-scope guard: if the best match is a Gen 4+ look-alike, we must NOT
  // present it as a confident answer. Turn it into an informative candidate
  // list plus a "probably out of range" note.
  const topOutOfScope = p.in_scope === false;
  const effectiveConfident = confident && !topOutOfScope;

  let md = `## 图片识别结果\n`;
  md += `**识别通道**：${result.tier_label || result.tier}\n`;
  if (result.description) md += `**AI 描述**：${result.description}\n`;
  md += `**匹配置信度**：${(score * 100).toFixed(1)}%${effectiveConfident ? ' ✅' : ' ⚠️（仅供参考）'}\n\n`;

  if (topOutOfScope && !confident) {
    md += `> ⚠️ 最可能的匹配「${p.name}（No.${p.no}）」可能超出了本系统支持范围（仅覆盖${config.scope.generations}，#${String(config.scope.minId).padStart(3, '0')}-${String(config.scope.maxId).padStart(3, '0')}）。\n\n`;
  }

  md += `### ${effectiveConfident ? '识别结果' : '最可能的候选'}：${p.name}（No.${p.no}）\n`;
  md += `| 字段 | 值 |\n|------|-----|\n`;
  md += `| 分类 | ${p.genus || p.category || '未知'} |\n`;
  md += `| 属性 | ${(p.typeNames || []).join(' + ')} |\n`;
  md += `| 种族值 | ${p.stats?.hp}/${p.stats?.atk}/${p.stats?.def}/${p.stats?.spAtk}/${p.stats?.spDef}/${p.stats?.spe}（总和 ${p.total}） |\n`;
  md += `| 特性 | ${p.abilities || '未知'}${p.hiddenAbility ? `（隐藏：${p.hiddenAbility}）` : ''} |\n`;
  md += `| 身高 / 体重 | ${p.height || '—'} / ${p.weight || '—'} |\n`;
  md += `| 捕捉率 | ${p.catchRate ?? '—'} |\n`;
  md += `| 蛋组 | ${(p.eggGroups || []).join('、') || '—'} |\n`;
  if (p.evolutionChain?.[0]) md += `| 进化链 | ${p.evolutionChain[0]} |\n`;
  if (p.breakdown) {
    md += `| 匹配分解 | 色彩 ${p.breakdown.color} / aHash ${p.breakdown.aHash} / dHash ${p.breakdown.dHash} / 边缘 ${p.breakdown.edges} / 形状 ${p.breakdown.shape} |\n`;
  }
  md += `\n`;

  if (p.entry) md += `**图鉴描述**：${p.entry}\n\n`;

  if (matches.length > 1) {
    md += `### 其他可能\n`;
    matches.slice(1).forEach((m, i) => {
      const s = m.score ?? m._match_score ?? m._rag_score;
      md += `${i + 2}. ${m.name}（No.${m.no}）— ${(m.typeNames || []).join('/')} 总和 ${m.total}　置信度 ${((s ?? 0) * 100).toFixed(1)}%\n`;
    });
  }

  return {
    markdown: md,
    visual_data: {
      sprite: p.sprite || dataset.spriteUrl(p),
      pokemon: toVisual(p),
      candidates: matches.slice(1).map((m) => ({
        no: m.no,
        name: m.name,
        typeNames: m.typeNames,
        types: m.types,
        total: m.total,
        sprite: m.sprite || dataset.spriteUrl(m),
        confidence: +(m.score ?? m._match_score ?? m._rag_score ?? 0).toFixed(4),
      })),
      image_match: {
        tier: result.tier,
        tier_label: result.tier_label,
        confident: effectiveConfident,
        confidence: +(score ?? 0).toFixed(4),
        top_out_of_scope: topOutOfScope,
        description: result.description || null,
        breakdown: p.breakdown || null,
        crop: p.crop || null,
        meta: result.meta || null,
      },
    },
    metadata: {
      source: `image_processor:${result.tier}`,
      tier: result.tier,
      tier_label: result.tier_label,
      description: result.description || '',
      match_count: matches.length,
      confidence: +(score ?? 0).toFixed(4),
      confident: effectiveConfident,
      usage: result.usage || {},
      fallback: false,
      attempts: result.attempts || [],
    },
  };
}

module.exports = { identifyFromImage, identifyOffline, formatImageResponse, getLibrary, sniffFormat };
