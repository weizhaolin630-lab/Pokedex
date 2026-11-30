/**
 * Module 7: Formatter
 *
 * Converts the AI responder's structured JSON into:
 *   1. Markdown text for the chat history panel
 *   2. A slim JSON payload for the frontend's visual components
 *      (radar chart, type badges, holo card, comparison table)
 *
 * Also provides rawFormat() — a code-only fallback when the
 * LLM fails, assembling a response purely from local dataset
 * without any prose generation.
 */

const config = require('../config');
const dataset = require('./localDataset');
const comparison = require('./comparison');

/** Local-mirror sprite, falling back to the upstream artwork URL. */
const spriteOf = (p) => (p ? dataset.spriteUrl(p) : null);

/** Compact record projection for the front-end (top screen / holo card). */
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
    evolutionDetail: p.evolutionDetail,
    defence: p.defence,
    signatureMoves: p.signatureMoves,
    entry: p.entry,
    sprite: spriteOf(p),
  };
}

/**
 * Format the full response for the frontend.
 * @param {object} aiResult - output from aiResponder.respond()
 * @param {object} routed - routing context
 * @returns {object} { markdown, visual_data, metadata }
 */
function format(aiResult, routed) {
  if (!aiResult.success) {
    const out = rawFormat(routed);
    // Keep the reason the LLM was skipped, so the frontend / logs can
    // distinguish "no API key", "points exhausted" and "timeout".
    out.metadata.llm_error = aiResult.error || null;
    return out;
  }

  const resp = aiResult.response;
  const md = buildMarkdown(resp);
  const visual = buildVisualData(resp, routed);

  return {
    markdown: md,
    visual_data: visual,
    metadata: {
      source: aiResult.source,
      route: routed.route,
      confidence: resp.confidence_score,
      llm_usage: aiResult.usage || {},
      fallback: false,
    },
  };
}

/**
 * 渲染知识库查询答案（道具/技能/性格/特性/剧情/道馆）。
 */
function buildKnowledgeMarkdown(kb) {
  let md = '';

  if (kb.type === 'story') {
    if (kb.gym) {
      const g = kb.gym;
      md = `## ${g.city}道馆（${g.type}系）\n`;
      md += `**馆主**：${g.leader}\n\n`;
      md += `| 项目 | 内容 |\n|------|------|\n`;
      md += `| 城市 | ${g.city} |\n`;
      md += `| 属性 | ${g.type} |\n`;
      md += `| 馆主 | ${g.leader} |\n`;
      md += `| 徽章 | ${g.badge} |\n`;
      md += `| 奖励技能机 | ${g.tm} |\n`;
      return md;
    }
    // 主线剧情概览
    md = `## 绿宝石386 主线剧情\n`;
    if (kb.storyline) {
      for (const c of kb.storyline) {
        md += `### 第${c.chapter}章 · ${c.title}\n`;
      }
      md += '\n';
    }
    if (kb.gyms && kb.gyms.length) {
      md += `### 8 个道馆\n`;
      md += `| 顺序 | 城市 | 属性 | 馆主 | 徽章 |\n|------|------|------|------|------|\n`;
      for (const g of kb.gyms) {
        md += `| ${g.order} | ${g.city} | ${g.type} | ${g.leader} | ${g.badge} |\n`;
      }
      md += '\n';
    }
    if (kb.elite_four) {
      md += `### 四大天王\n`;
      md += kb.elite_four.map((e) => `- ${e.name}（${e.type}系）`).join('\n') + '\n\n';
    }
    if (kb.champion) {
      md += `### 冠军\n${kb.champion.name}（${kb.champion.type}系）\n`;
    }
    return md;
  }

  const e = kb.entity;
  if (e) {
    const labels = { item: '道具', skill: '技能', nature: '性格', species: '特性' };
    const label = labels[kb.type] || '条目';
    md = `## ${e.cn}（${label}）\n`;
    md += `| 字段 | 值 |\n|------|-----|\n`;
    md += `| 中文名 | ${e.cn} |\n`;
    if (e.en) md += `| 英文名 | ${e.en} |\n`;
    if (e.jp) md += `| 日文名 | ${e.jp} |\n`;
    if (e.desc) md += `| 说明 | ${e.desc} |\n`;
    if (e.id !== undefined) md += `| 编号 | ${e.id} |\n`;
    return md;
  }

  // 组合别名（三神柱等）：成员概览 + 图片
  if (kb.type === 'group' && kb.members) {
    md = `## ${kb.alias}（${kb.members.length} 只）\n\n`;
    md += '| 宝可梦 | 属性 | 获得方式 |\n|--------|------|----------|\n';
    for (const m of kb.members) {
      md += `| #${m.no} ${m.name} | ${(m.typeNames || []).join('/')} | ${m.obtain || '见攻略图'} |\n`;
    }
    md += '\n';
    if (kb.images?.length) md += renderGuideImages(kb.images);
    return md;
  }

  // 进化查询
  if (kb.type === 'evolution') {
    if (kb.note) return `## 进化查询\n${kb.note}\n`;
    const p = kb.pokemon;
    if (!p || p.missing) {
      return `## 进化查询\n没有找到「${p?.name || '?'}」的进化资料。请确认宝可梦名称。\n`;
    }
    md = `## ${p.name} 的进化链\n\n`;
    for (const step of p.chain || []) md += `- ${step}\n`;
    if (p.to?.length) {
      md += '\n| 进化方向 | 条件 |\n|----------|------|\n';
      for (const t of p.to) md += `| → #${t.no} ${t.name} | ${t.condition || '—'} |\n`;
    }
    md += '\n';
    if (kb.images?.length) md += renderGuideImages(kb.images);
    return md;
  }

  // 繁殖/生蛋查询
  if (kb.type === 'breeding') {
    md = `## 繁殖与生蛋机制\n\n`;
    if (kb.eggMechanics) md += `**出蛋机制**：${kb.eggMechanics}\n\n`;
    if (kb.alphaTable?.length) {
      md += `| 训练家ID | 精灵种族 | 出蛋概率 α/100 |\n|----------|----------|----------------|\n`;
      for (const a of kb.alphaTable) {
        md += `| ${a.trainerIdDiff ? '不同' : '相同'} | ${a.speciesSame ? '相同' : '不同'} | ${a.alpha}% |\n`;
      }
      md += '\n';
      md += `> 种族相同 = 双方编号相同或双方有进化关系。\n\n`;
    }
    if (kb.ivInheritance) md += `**个体值遗传**：${kb.ivInheritance.rule}\n`;
    if (kb.images?.length) md += '\n' + renderGuideImages(kb.images);
    return md;
  }

  // 商店查询
  if (kb.type === 'shop') {
    if (kb.town) {
      md = `## ${kb.town} 商店\n\n`;
      if (!kb.items?.length) return md + '没有该城镇的商店数据。\n';
      md += '| 道具 | 说明 |\n|------|------|\n';
      for (const it of kb.items) {
        md += `| ${it.name}${it.en ? ` (${it.en})` : ''} | ${it.desc || '—'} |\n`;
      }
      return md;
    }
    if (kb.item) {
      md = `## ${kb.item} 购买地点\n\n`;
      if (!kb.soldAt?.length) return md + `数据里没有城镇出售「${kb.item}」。可能是野外拾取或剧情获得。\n`;
      md += '| 城镇 | 备注 |\n|------|------|\n';
      for (const s of kb.soldAt) md += `| ${s.town} | ${s.desc || '—'} |\n`;
      return md;
    }
    const towns = kb.towns || [];
    return `## 商店查询\n请告诉我想查哪个城镇的商店（如「天元市商店」），或哪种道具在哪买（如「超级球在哪买」）。\n`;
  }

  // 列表型（未识别到具体实体）
  if (kb.list) {
    const labels = { item: '道具', skill: '技能', nature: '性格', species: '特性' };
    md = `## ${labels[kb.type] || '知识'}列表\n`;
    md += kb.list.join('、') + '\n\n';
    md += `请告诉我具体名称，例如「大师球」「地震」「固执」等。\n`;
    return md;
  }

  return '未找到相关知识条目。';
}

/** 攻略图片附件 → markdown（图片 + 标题） */
function renderGuideImages(images) {
  if (!images?.length) return '';
  let md = '**附：攻略图片**\n\n';
  for (const img of images) {
    md += `![${img.alt || img.title || ''}](${img.url})\n*${img.title || ''}*\n\n`;
  }
  return md;
}

/**
 * Fallback formatter: build a response purely from local data.
 * Used when the LLM API is unavailable.
 */
function rawFormat(routed) {
  const rd = routed.retrieved_data;
  const p = rd?.primary;
  const s = rd?.secondary;

  // ── 知识库查询（道具/技能/性格/特性/剧情/道馆）──────────
  if (routed.route === 'knowledge' && routed.knowledge) {
    const md = buildKnowledgeMarkdown(routed.knowledge);
    return {
      markdown: md,
      visual_data: { sprite: null, pokemon: null, type_chart: null, candidates: [], knowledge: routed.knowledge },
      metadata: {
        source: 'knowledge',
        route: 'knowledge',
        confidence: routed.confidence || 0,
        fallback: false,
      },
    };
  }

  if (!p) {
    return {
      markdown: '【图鉴检索结果】\n未能在本地数据库中找到匹配的宝可梦。\n请尝试提供更多特征信息（如颜色、属性、外形关键词），或使用图片上传功能。',
      visual_data: { sprite: null, pokemon: null, type_chart: null, candidates: [] },
      metadata: {
        source: 'raw_fallback',
        route: routed.route,
        confidence: 0,
        fallback: true,
      },
    };
  }

  // ── Comparison mode ──────────────────────────────────────
  if (routed.route === 'compare' && s) {
    // Preferred path: the shared comparison builder. Same numbers as
    // POST /api/compare, so chat and the compare panel can never diverge.
    if (rd.comparison?.ok) {
      return {
        markdown: comparison.toMarkdown(rd.comparison),
        visual_data: buildComparisonVisual(rd.comparison, rd.candidates || []),
        metadata: {
          source: 'raw_fallback',
          route: 'compare',
          confidence: routed.confidence || 0,
          fallback: true,
          comparison: rd.comparison,
        },
      };
    }

    let md = `## ${p.name} VS ${s.name}\n`;
    md += `**对比结论**：${p.name} (No.${p.no}, ${p.typeNames.join('/')}) vs ${s.name} (No.${s.no}, ${s.typeNames.join('/')})\n\n`;
    md += `### 种族值对比\n`;
    md += `| 属性 | ${p.name} | ${s.name} | 优势方 |\n`;
    md += `|------|----------|----------|--------|\n`;
    const stats = ['hp','atk','def','spAtk','spDef','spe'];
    const statNames = { hp:'HP', atk:'攻击', def:'防御', spAtk:'特攻', spDef:'特防', spe:'速度' };
    for (const key of stats) {
      const v1 = p.stats[key], v2 = s.stats[key];
      const winner = v1 > v2 ? p.name : v2 > v1 ? s.name : '平手';
      md += `| ${statNames[key]} | ${v1} | ${v2} | ${winner} |\n`;
    }
    md += `| **总和** | **${p.total}** | **${s.total}** | ${p.total > s.total ? p.name : s.total > p.total ? s.name : '平手'} |\n\n`;

    // Type effectiveness
    if (rd.type_chart) {
      const tc = rd.type_chart;
      if (tc.attacker_to_defender && tc.attacker_to_defender.length > 0) {
        md += `### ${p.name} → ${s.name} 属性克制\n`;
        for (const r of tc.attacker_to_defender) {
          md += `- ${r.attacker_type} → ${r.defender_type}: ${r.multiplier}x (${r.label})\n`;
        }
        md += '\n';
      }
      if (tc.defender_to_attacker && tc.defender_to_attacker.length > 0) {
        md += `### ${s.name} → ${p.name} 属性克制\n`;
        for (const r of tc.defender_to_attacker) {
          md += `- ${r.attacker_type} → ${r.defender_type}: ${r.multiplier}x (${r.label})\n`;
        }
        md += '\n';
      }
    }

    // Quick summary
    md += `### 对战建议\n`;
    const pAdvantage = (rd.type_chart?.attacker_to_defender || []).reduce((sum, r) => sum + (r.multiplier >= 2 ? 1 : 0), 0);
    const sAdvantage = (rd.type_chart?.defender_to_attacker || []).reduce((sum, r) => sum + (r.multiplier >= 2 ? 1 : 0), 0);
    if (pAdvantage > sAdvantage) {
      md += `${p.name}在属性克制上占据优势（${pAdvantage}个效果绝佳 vs ${sAdvantage}个）。`;
    } else if (sAdvantage > pAdvantage) {
      md += `${s.name}在属性克制上占据优势（${sAdvantage}个效果绝佳 vs ${pAdvantage}个）。`;
    } else {
      md += `双方属性克制相当，需根据种族值和配招判断。`;
    }
    if (p.total > s.total) md += ` ${p.name}种族值更高(${p.total} vs ${s.total})。`;
    else if (s.total > p.total) md += ` ${s.name}种族值更高(${s.total} vs ${p.total})。`;

    return {
      markdown: md,
      visual_data: {
        sprite: spriteOf(p),
        pokemon: toVisual(p),
        secondary: toVisual(s),
        type_chart: rd.type_chart,
        comparison: rd.comparison || null,
        candidates: rd.candidates || [],
      },
      metadata: {
        source: 'raw_fallback',
        route: 'compare',
        confidence: routed.confidence || 0,
        fallback: true,
      },
    };
  }

  // ── Standard identify/location mode ──────────────────────
  const MISSING = '[暂不晓得哦～]';
  const nn = (v) => (v === undefined || v === null || v === '' ? MISSING : v);
  const nnArr = (v) => (Array.isArray(v) && v.length ? v.join(' → ') : MISSING);

  let md = `## ${p.name} (No.${p.no})\n`;
  md += `**结论**：成功匹配到 ${p.name}（${nn(p.enName)} / ${nn(p.jpName)}）。\n\n`;
  md += `### 详细资料\n`;
  md += `| 字段 | 值 |\n|------|-----|\n`;
  md += `| 分类 | ${nn(p.category || p.genus)} |\n`;
  md += `| 属性 | ${(p.typeNames && p.typeNames.length) ? p.typeNames.join(' + ') : MISSING} |\n`;
  md += `| 种族值总和 | ${nn(p.total)} |\n`;
  md += `| HP/攻/防/特攻/特防/速 | ${p.stats ? `${p.stats.hp}/${p.stats.atk}/${p.stats.def}/${p.stats.spAtk}/${p.stats.spDef}/${p.stats.spe}` : MISSING} |\n`;
  md += `| 特性 | ${nn(p.abilities)} (隐藏: ${nn(p.hiddenAbility)}) |\n`;
  md += `| 身高/体重 | ${nn(p.height)} / ${nn(p.weight)} |\n`;
  md += `| 进化链 | ${nnArr(p.evolutionChain)} |\n`;
  md += `| 捕捉率 | ${nn(p.catchRate)} |\n\n`;

  md += `### 图鉴描述\n${nn(p.entry)}\n\n`;

  if (rd?.location_data) {
    const loc = rd.location_data;
    md += `### 捕捉攻略（${loc.game || config.scope.fallbackGame}）\n`;
    if (loc.obtain) {
      // 新版绿宝石386 数据：obtain 直接描述获得方式
      md += `1. **获得方式**：${loc.obtain}\n`;
      if (loc.name && loc.name !== p.name) md += `   （游戏内名称：${loc.name}）\n`;
      md += `2. **地区**：${nn(loc.region)}${loc.generation ? `（第${loc.generation}世代）` : ''}\n`;
      if (loc.method) md += `3. **遇敌方式**：${loc.method}\n`;
      if (loc.level) md += `4. **等级区间**：${loc.level}\n`;
      if (loc.prerequisites) md += `5. **前置条件**：${loc.prerequisites}\n`;
      if (loc.notes) md += `6. **注意事项**：${loc.notes}\n`;
      md += loc.screenshot
        ? `7. **地点截图**：${loc.screenshot}\n`
        : `7. **地点截图**：[暂不晓得哦～] 未收录该地点的游戏截图\n`;
    } else {
      // 旧版数据格式（location/method/level 字段）
      md += `1. **地点**：${loc.location} (${loc.region || MISSING})\n`;
      md += `2. **方式**：${loc.method || MISSING}，等级 ${loc.level ?? MISSING}\n`;
      md += `3. **前置条件**：${loc.prerequisites || MISSING}\n`;
      md += `4. **推荐球种**：${loc.recommended_balls || MISSING}\n`;
      if (loc.notes) md += `5. **注意**：${loc.notes}\n`;
      md += loc.screenshot
        ? `6. **地点截图**：${loc.screenshot}\n`
        : `6. **地点截图**：[暂不晓得哦～] 未收录该地点的游戏截图\n`;
    }
    md += '\n';
    if (rd?.guide_images?.length) md += renderGuideImages(rd.guide_images);
  } else {
    md += `### 捕捉攻略\n本系统暂未收录 ${p.name} 的捕捉路线，[暂不晓得哦～]。可以改用其进化前形态查询，或直接输入「${p.name} 怎么进化」了解进化条件。\n\n`;
  }

  if (p.strategy) {
    md += `### 对战建议\n${p.strategy}\n`;
  }

  if (rd?.candidates && rd.candidates.length > 0) {
    md += `\n### 候选列表\n`;
    rd.candidates.forEach((c, i) => {
      md += `${i + 1}. ${c.name} (No.${c.no}) — ${(c.typeNames || []).join('/')} 总和${c.total}\n`;
    });
  }

  return {
    markdown: md,
    visual_data: {
      sprite: spriteOf(p),
      pokemon: toVisual(p),
      secondary: rd.secondary ? toVisual(rd.secondary) : null,
      type_chart: rd.type_chart,
      comparison: rd.comparison || null,
      location: rd.location_data || null,
      game: buildGameJump(rd),
      candidates: rd.candidates || [],
    },
    metadata: {
      source: 'raw_fallback',
      route: routed.route,
      confidence: routed.confidence || 0,
      fallback: true,
    },
  };
}

/**
 * Visual payload for a comparison — dual sprites, stat rows and the
 * derived verdict, all pre-computed so the front-end renders without logic.
 */
function buildComparisonVisual(cmp, candidates = []) {
  return {
    sprite: cmp.a.sprite,
    pokemon: toVisual(cmp.a),
    secondary: toVisual(cmp.b),
    type_chart: cmp.effectiveness,
    comparison: cmp,
    verdict: cmp.verdict,
    headline: cmp.headline,
    differences: {
      stats: cmp.stats,
      totals: cmp.totals,
      stat_wins: cmp.stat_wins,
      advantages: cmp.advantages,
    },
    candidates,
  };
}

/**
 * Build Markdown from the structured AI response.
 */
function buildMarkdown(resp) {
  let md = `## ${resp.title}\n`;
  md += `**结论**：${resp.summary_conclusion}\n`;

  if (resp.detail_table_or_card) {
    md += `\n### 详细资料与参数对比\n${resp.detail_table_or_card}\n`;
  }

  if (resp.reasoning_or_steps && resp.reasoning_or_steps.length > 0) {
    md += `\n### 推理依据 / 捕捉路线\n`;
    resp.reasoning_or_steps.forEach((item, i) => {
      md += `${i + 1}. ${item}\n`;
    });
  }

  if (resp.recommendation_or_tips && resp.recommendation_or_tips.length > 0) {
    md += `\n### 对战建议 / 注意事项\n`;
    resp.recommendation_or_tips.forEach((item, i) => {
      md += `${i + 1}. ${item}\n`;
    });
  }

  if (resp.candidates && resp.candidates.length > 0) {
    md += `\n### 候选宝可梦\n`;
    resp.candidates.forEach((c, i) => {
      md += `${i + 1}. ${c}\n`;
    });
  }

  if (resp.clarification_needed && resp.clarification_question) {
    md += `\n> ${resp.clarification_question}\n`;
  }

  return md;
}

/**
 * 由地点数据推导「进入游戏」深链参数。
 *
 * 约定：锚点名取地点名的第一段（去掉括号里的方位说明），
 * 例如 "天空之柱顶层（暮水镇右侧）" → "天空之柱顶层"。
 * 若地点条目显式提供了 anchor 字段，则以它为准。
 */
function buildGameJump(rd) {
  const loc = rd?.location_data;
  if (!loc) return null;

  // 新版绿宝石386：obtain 字段，没有明确的 location/anchor，则不生成深链
  if (loc.obtain && !loc.location) return null;

  if (!loc.location) return null;
  const anchor = (loc.anchor || String(loc.location).split(/[（(]/)[0]).trim();
  if (!anchor) return null;

  return {
    mode: 'location',
    anchor,
    scene: loc.location,
    location: loc.location,
    region: loc.region || null,
    label: `进入游戏 · 前往「${anchor}」`,
    hint: '需要该地点的锚点存档；没有时会提示你先走到那里并存档',
  };
}

/**
 * Build visual data payload for the frontend UI components.
 */
function buildVisualData(resp, routed) {
  const p = resp.pokemon_data || routed.retrieved_data?.primary;
  const rd = routed.retrieved_data || {};

  return {
    sprite: resp.sprite || spriteOf(p),
    pokemon: toVisual(p),
    secondary: rd.secondary ? toVisual(rd.secondary) : null,
    type_chart: rd.type_chart || null,
    comparison: rd.comparison || null,
    verdict: rd.comparison?.verdict || null,
    headline: rd.comparison?.headline || null,
    differences: rd.comparison ? {
      stats: rd.comparison.stats,
      totals: rd.comparison.totals,
      stat_wins: rd.comparison.stat_wins,
      advantages: rd.comparison.advantages,
    } : null,
    location: rd.location_data || null,
    game: buildGameJump(rd),
    candidates: rd.candidates || [],
  };
}

module.exports = { format, rawFormat, buildKnowledgeMarkdown };
