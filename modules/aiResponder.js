/**
 * Module 6: AI Responder
 *
 * Takes routed data (from router) + user query, constructs a
 * minimal-token system prompt with the retrieved local data as
 * structured context, and calls an OpenAI-compatible LLM.
 *
 * The LLM only needs to FORMAT pre-retrieved data into natural
 * prose — it does NOT do classification, retrieval, or reasoning.
 * This keeps token consumption minimal.
 *
 * If the LLM fails, the caller falls back to formatter.rawFormat()
 * which returns structured data without prose.
 */

const config = require('../config');
const webSearch = require('./webSearch');

/**
 * Generate a response based on routed data.
 * @param {object} routed - output from router.route()
 * @param {string} userInput - original user text
 * @param {object} [llmOverride] - per-request LLM credentials from the client:
 *   { apiKey, baseUrl?, model? }. When omitted, falls back to config.llm
 *   (which has no key by default → short-circuits with `no_api_key`).
 * @returns {Promise<object>} { success, response, source, usage }
 */
async function respond(routed, userInput, llmOverride) {
  // ── Short-circuit routes that don't need LLM ─────────────
  if (routed.route === 'clarification' || routed.route === 'out_of_scope' ||
      routed.route === 'generation_exceeded' || routed.route === 'knowledge') {
    const kb = routed.knowledge;
    if (routed.route === 'knowledge' && kb) {
      // 知识库答案直接由 formatter 渲染（走 raw 路径），这里返回占位
      return {
        success: false,
        source: 'knowledge',
        error: { reason: 'knowledge_direct', message: '知识库查询，无需 LLM' },
        raw_data: null,
        route: routed.route,
      };
    }
    return {
      success: true,
      source: 'direct',
      response: {
        title: routed.route === 'generation_exceeded'
          ? '超出支持范围'
          : routed.route === 'clarification'
            ? '需要更多信息'
            : '超出图鉴范围',
        category: routed.route,
        summary_conclusion: routed.clarification_question || '',
        detail_table_or_card: '',
        reasoning_or_steps: [],
        recommendation_or_tips: [],
        confidence_score: routed.confidence || 0,
        candidates: routed.pokemon_names || [],
        clarification_needed: true,
        clarification_question: routed.clarification_question || '',
      },
      usage: { input_tokens: 0, output_tokens: 0 },
    };
  }

  // ── Build context from local data ────────────────────────
  const context = buildContext(routed, userInput);

  // ── Web search supplement (if local data is missing) ─────
  if (shouldSearchWeb(routed)) {
    const searchQuery = routed.pokemon_names[0] || userInput;
    const searchResult = await webSearch.search(searchQuery);
    if (searchResult.success) {
      context.web_search = webSearch.formatForPrompt(searchResult);
    }
  }

  // ── Build the minimal-token prompt ───────────────────────
  const systemPrompt = buildSystemPrompt(routed.route);
  const userPrompt = buildUserPrompt(routed, context, userInput);

  // ── Call LLM ─────────────────────────────────────────────
  const result = await callLLM(systemPrompt, userPrompt, llmOverride);

  if (!result.success) {
    // LLM failed — signal caller to use raw formatting
    return {
      success: false,
      source: 'llm_failed',
      error: result.error,
      raw_data: routed.retrieved_data,
      route: routed.route,
    };
  }

  // ── Parse LLM response ───────────────────────────────────
  const parsed = parseLLMResponse(result.text, routed);

  return {
    success: true,
    source: 'llm',
    response: parsed,
    usage: result.usage,
  };
}

// ── Context builder ──────────────────────────────────────────

function buildContext(routed, userInput) {
  const ctx = {};
  const rd = routed.retrieved_data;

  if (rd?.primary) {
    ctx.primary_pokemon = formatPokemonForContext(rd.primary);
  }
  if (rd?.secondary) {
    ctx.secondary_pokemon = formatPokemonForContext(rd.secondary);
  }
  if (rd?.candidates && rd.candidates.length > 0) {
    ctx.candidates = rd.candidates.map((p) => ({
      no: p.no,
      name: p.name,
      types: p.typeNames,
      total: p.total,
      // 带上匹配分，供 LLM 在「可能A也可能是B」时引用；缺失则用名次近似
      score: +(p._match_score ?? p._rag_score ?? (1 - 0.1 * (rd.candidates.indexOf(p) + 1))).toFixed(3),
    }));
  }
  // 识别主结果与次选之间的置信度差，帮助 LLM 判断是否需要「委婉表达」
  if (rd?.primary && ctx.candidates?.length) {
    ctx.confidence_gap = +(1 - (ctx.candidates[0]?.score ?? 0)).toFixed(3);
  }
  if (rd?.type_chart) {
    ctx.type_effectiveness = rd.type_chart.summary;
  }
  if (rd?.comparison?.ok) {
    // Pre-derived comparison — the LLM is told the verdict and the numbers so
    // it never has to (and never gets to) recompute or contradict them.
    const cmp = rd.comparison;
    ctx.comparison = {
      headline: cmp.headline,
      verdict: cmp.verdict,
      stat_rows: cmp.stats.map((r) => `${r.label}: ${cmp.a.name} ${r.a} / ${cmp.b.name} ${r.b} → ${r.winner === 'a' ? cmp.a.name : r.winner === 'b' ? cmp.b.name : '平'}`),
      totals: `${cmp.a.name} ${cmp.totals.a} / ${cmp.b.name} ${cmp.totals.b}`,
      effectiveness: `[${cmp.a.name}→${cmp.b.name} ${cmp.effectiveness.forward_multiplier}x (${cmp.effectiveness.forward_label})] [${cmp.b.name}→${cmp.a.name} ${cmp.effectiveness.backward_multiplier}x (${cmp.effectiveness.backward_label})]`,
      notes: cmp.notes,
    };
  }
  if (rd?.location_data) {
    ctx.location_data = rd.location_data;
  }

  return ctx;
}

function formatPokemonForContext(p) {
  return {
    no: p.no,
    name: p.name,
    en_name: p.enName,
    category: p.category,
    genus: p.genus,
    types: p.typeNames,
    stats: p.stats,
    total: p.total,
    abilities: p.abilities,
    hidden_ability: p.hiddenAbility,
    height: p.height,
    weight: p.weight,
    egg_groups: p.eggGroups,
    evolution: p.evolutionChain,
    catch_rate: p.catchRate,
    defence: p.defence,
    signature_moves: p.signatureMoves,
    entry: p.entry,
    strategy: p.strategy,
    sprite: p.sprite,
  };
}

function shouldSearchWeb(routed) {
  const rd = routed.retrieved_data;
  // Search if no primary pokemon found, or location data missing
  if (routed.route === 'location' && !rd?.location_data) return true;
  if (routed.route === 'identify' && !rd?.primary) return true;
  return false;
}

// ── Prompt builders ──────────────────────────────────────────

function buildSystemPrompt(route) {
  const base =
    '你是精灵图鉴AI助手，一名权威的宝可梦专家。\n' +
    '目标用户：宝可梦游戏玩家。\n' +
    '回答语言：简体中文。\n' +
    '回答规范：先结论、后细节、再建议。\n' +
    '数据缺失时标注"[暂不晓得哦～]"，严禁编造任何数值、地点、招式或特性。\n' +
    '攻略数据默认依据GBA版《口袋妖怪：漆黑的魅影》5.0/EX。\n' +
    `支持范围：${config.scope.generations}（全国图鉴 #${String(config.scope.minId).padStart(3, '0')}-#${config.scope.maxId}）。\n` +
    '超出该范围的问题不要编造数据，直接说明超出范围。\n\n' +
    '以下数据已由本地系统检索完成，你只需将其组织为规范化的回答。\n' +
    '不要添加检索数据以外的虚构信息，也不要改动词条中的数值。\n' +
    '若候选列表中最高置信度不足（confidence_score < 0.7），请在 conclusion 中说明"可能是…，也可能是…"，并把候选放入 candidates 字段。\n\n' +
    '只返回一个JSON对象，包含以下字段：\n' +
    '{\n' +
    '  "title": "标题",\n' +
    '  "category": "identify|compare|location",\n' +
    '  "summary_conclusion": "一句话结论",\n' +
    '  "detail_table_or_card": "详细资料或对比表格(Markdown格式)",\n' +
    '  "reasoning_or_steps": ["推理依据或捕捉步骤1", "步骤2"],\n' +
    '  "recommendation_or_tips": ["建议1", "建议2"],\n' +
    '  "confidence_score": 0.0到1.0的数字,\n' +
    '  "candidates": ["候选宝可梦名"],\n' +
    '  "clarification_needed": false,\n' +
    '  "clarification_question": ""\n' +
    '}';

  const routeHint = {
    identify: '\n当前任务：识别宝可梦，返回完整个体资料。信息卡应包含：编号、中文名/英文名/日文名、分类、属性、六维种族值与总和、特性（含隐藏）、身高体重、蛋组、进化链、捕捉率。',
    compare: '\n当前任务：对比两只宝可梦，生成并排对比表和综合结论。结论必须引用本地程序已计算的数值（种族值/克制倍率），不得自行重新计算或修改。',
    location: '\n当前任务：提供捕捉攻略，包含世代与地区、地点、遇敌方式、等级区间、稀有度、前置条件与注意事项。数据缺失时逐项标注"[暂不晓得哦～]"。',
  };

  return base + (routeHint[route] || '');
}

function buildUserPrompt(routed, context, userInput) {
  const parts = [
    `用户问题：${userInput}`,
    `路由类型：${routed.route}`,
  ];

  if (context.primary_pokemon) {
    parts.push(`主宝可梦数据：${JSON.stringify(context.primary_pokemon)}`);
  }
  if (context.secondary_pokemon) {
    parts.push(`对比宝可梦数据：${JSON.stringify(context.secondary_pokemon)}`);
  }
  if (context.type_effectiveness) {
    parts.push(`属性克制关系：${context.type_effectiveness}`);
  }
  if (context.comparison) {
    parts.push(`对比结论（已由本地程序计算，不得修改数值）：${context.comparison.headline}；${context.comparison.verdict}`);
    parts.push(`对比逐项数值：${context.comparison.stat_rows.join('；')}`);
    parts.push(`种族值总和：${context.comparison.totals}`);
    parts.push(`伤害倍率：${context.comparison.effectiveness}`);
    if (context.comparison.notes?.length) {
      parts.push(`对战要点数据：${context.comparison.notes.join('；')}`);
    }
  }
  if (context.location_data) {
    parts.push(`捕捉地点数据：${JSON.stringify(context.location_data)}`);
  }
  if (context.candidates) {
    parts.push(`候选宝可梦（含匹配分）：${JSON.stringify(context.candidates)}`);
  }
  if (context.confidence_gap !== undefined) {
    parts.push(`主结果与次选置信度差：${context.confidence_gap}（差距小说明识别不确定，建议并列说明）`);
  }
  if (context.web_search) {
    parts.push(`补充信息：${context.web_search}`);
  }

  parts.push('请基于以上数据生成规范化的JSON回答。');

  return parts.join('\n');
}

// ── LLM call ─────────────────────────────────────────────────

/**
 * Call the OpenAI-compatible LLM (DeepSeek by default).
 * Credentials are resolved per-request: the client's override wins, then the
 * server config. With no key anywhere, this short-circuits so the frontend
 * can prompt the user to configure one.
 */
async function callLLM(systemPrompt, userPrompt, llmOverride = {}) {
  const baseUrl = llmOverride.baseUrl || config.llm.baseUrl;
  const apiKey = llmOverride.apiKey || config.llm.apiKey;
  const model = llmOverride.model || config.llm.model;

  // No key anywhere → dedicated reason, no pointless network round-trip.
  if (!apiKey) {
    return {
      success: false,
      error: { reason: 'no_api_key', status: 0, message: '尚未配置 DeepSeek API Key' },
    };
  }

  const url = `${baseUrl}${config.llm.endpoint}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.llm.timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        stream: false,
        max_tokens: config.llm.maxTokens,
        temperature: config.llm.temperature,
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok) {
      const errBody = await response.text();
      let parsedBody = null;
      try { parsedBody = JSON.parse(errBody); } catch { /* not JSON */ }
      return {
        success: false,
        error: {
          reason: mapLlmError(response.status, parsedBody),
          status: response.status,
          code: parsedBody?.error?.code || null,
          message: parsedBody?.error?.message || parsedBody?.message || errBody.substring(0, 300),
        },
      };
    }

    const data = await response.json();
    const text = data.choices?.[0]?.message?.content || '';

    return {
      success: true,
      text,
      usage: {
        input_tokens: data.usage?.prompt_tokens || 0,
        output_tokens: data.usage?.completion_tokens || 0,
      },
    };
  } catch (err) {
    clearTimeout(timeout);
    if (err.name === 'AbortError') {
      return { success: false, error: { reason: 'timeout', message: 'LLM timed out' } };
    }
    return { success: false, error: { reason: 'network', message: err.message } };
  }
}

/**
 * Map an OpenAI/DeepSeek error response to a stable, human-actionable reason
 * the frontend can translate into a friendly message.
 */
function mapLlmError(status, body) {
  const type = body?.error?.type || body?.type || '';
  const code = body?.error?.code || body?.code || '';
  if (status === 401 || code === 'invalid_api_key' || /authentication/i.test(type)) return 'invalid_api_key';
  if (status === 402 || code === 'insufficient_balance' || /insufficient/i.test(type)) return 'insufficient_balance';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'provider_error';
  return `http_${status}`;
}

/**
 * Lightweight connectivity probe for the frontend's "test connection" button.
 * Sends a single trivial completion and reports whether the key works.
 * @param {object} [llmOverride] - { apiKey, baseUrl?, model? }
 */
async function testConnection(llmOverride = {}) {
  const result = await callLLM(
    'You are a connectivity probe. Reply with exactly the word: ok',
    'ping',
    llmOverride
  );
  if (result.success) {
    return { success: true, message: '连接成功', model: llmOverride.model || config.llm.model };
  }
  return {
    success: false,
    reason: result.error.reason,
    status: result.error.status,
    message: result.error.message,
  };
}

// ── Response parser ──────────────────────────────────────────

function parseLLMResponse(text, routed) {
  // Try to extract JSON from the response
  let parsed = null;
  try {
    // Remove markdown code fences if present
    const cleaned = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    parsed = JSON.parse(cleaned);
  } catch {
    // If JSON parse fails, wrap the raw text as the conclusion
    parsed = {
      title: '查询结果',
      category: routed.route,
      summary_conclusion: text.substring(0, 500),
      detail_table_or_card: '',
      reasoning_or_steps: [],
      recommendation_or_tips: [],
      confidence_score: routed.confidence || 0.5,
      candidates: [],
      clarification_needed: false,
      clarification_question: '',
    };
  }

  // Ensure all required fields exist
  return {
    title: parsed.title || '查询结果',
    category: parsed.category || routed.route,
    summary_conclusion: parsed.summary_conclusion || '',
    detail_table_or_card: parsed.detail_table_or_card || '',
    reasoning_or_steps: Array.isArray(parsed.reasoning_or_steps) ? parsed.reasoning_or_steps : [],
    recommendation_or_tips: Array.isArray(parsed.recommendation_or_tips) ? parsed.recommendation_or_tips : [],
    confidence_score: typeof parsed.confidence_score === 'number' ? parsed.confidence_score : 0.5,
    candidates: Array.isArray(parsed.candidates) ? parsed.candidates : [],
    clarification_needed: parsed.clarification_needed || false,
    clarification_question: parsed.clarification_question || '',
    sprite: routed.retrieved_data?.primary?.sprite || null,
    pokemon_data: routed.retrieved_data?.primary || null,
  };
}

module.exports = { respond, testConnection };
