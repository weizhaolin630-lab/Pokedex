/**
 * Module 2: Router (pure program logic)
 *
 * Takes JEV classification output + the local dataset module,
 * performs confidence-based routing, extracts Pokémon names
 * from the user's text using the alias table, and dispatches
 * to the appropriate data-retrieval handler.
 *
 * No external API calls — this is deterministic code.
 */

const config = require('../config');
const dataset = require('./localDataset');
const vectorRag = require('./vectorRag');
const comparison = require('./comparison');

// Confidence thresholds from config
const TH = config.thresholds;

/**
 * Main routing entry point.
 * @param {object} jevResult - output from jevClassifier.classify()
 * @param {string} userInput - raw user text (for name extraction)
 * @returns {Promise<object>} routing decision + extracted data
 */
async function route(jevResult, userInput) {
  // ── Fallback: JEV failed entirely ────────────────────────
  if (!jevResult.success) {
    return fallbackClassify(jevResult, userInput);
  }

  const cls = jevResult.classification;

  // ── 知识库查询（道具/技能/性格/特性/剧情）优先检测 ──────
  // 在宝可梦名称抽取之前，先看用户是否在问游戏知识库内容。
  // 这保证了「大师球怎么得」「地震是什么招式」「固执性格」等查询
  // 不会因为不是宝可梦名而被 JEV 判为闲聊拒答。
  const kbHit = detectKnowledgeQuery(userInput);
  if (kbHit) {
    return buildKnowledgeAnswer(kbHit, cls.request_type_confidence);
  }

  // ── Confidence gate ──────────────────────────────────────
  if (cls.request_type_confidence < TH.jevFallback) {
    // Very low confidence — use keyword-based fallback
    return fallbackClassify(jevResult, userInput);
  }

  // ── Extract pokemon names (strict / deterministic) ───────
  // Strict extraction ONLY consults the name + alias tables. Recall-based
  // candidates (fuzzy / vector) are gathered later and only on routes that
  // genuinely need to guess — otherwise a chatty sentence gets "recalled"
  // into a Pokémon and slips past the out-of-scope gate.
  const strictNames = extractPokemonNames(userInput);

  // ── Scope guard (deterministic, runs BEFORE clarification) ─
  // The supported range is Gen 1-3 (#001-#386). A Gen 4+ Pokémon must be
  // reported as out of range even when the question itself is clear,
  // and even though the local mirror also holds #387-#493.
  const scopeHit = checkScope(strictNames, userInput);
  if (scopeHit) {
    return buildScopeExceeded(scopeHit);
  }

  // ── Out of scope: model says so, code has no contrary evidence ──
  // Honor the model here. This is the one gate where "no local match"
  // must NOT be resolved by recall — that is how small talk ends up
  // answered with a semantically-similar Pokémon.
  if (strictNames.length === 0 && cls.request_type === 'out_of_scope') {
    return {
      route: 'out_of_scope',
      reason: 'not_pokemon_related',
      clarification_question:
        '我是精灵图鉴助手，可以帮您识别宝可梦、对比宝可梦实力、或查询捕捉攻略。\n' +
        `支持范围：${config.scope.generations}（#${pad3(config.scope.minId)}-${pad3(config.scope.maxId)}）。\n` +
        '请输入与宝可梦相关的问题，或上传一张图片让我帮您识别。',
      pokemon_names: [],
      retrieved_data: null,
      confidence: cls.request_type_confidence,
    };
  }

  // ── Resolve names: strict first, bounded recall as fallback ──
  let pokemonNames = strictNames.slice();
  if (pokemonNames.length === 0) {
    if (cls.clarification_needed > 0.6) {
      // Vague query — a strong semantic hit can still rescue it.
      const ragResults = recallNames(userInput);
      if (ragResults.length === 0) {
        return {
          route: 'clarification',
          reason: 'low_confidence',
          clarification_question:
            '您的查询信息不够明确，请补充更多细节（例如宝可梦的名称、颜色、属性或外形特征）。',
          pokemon_names: [],
          retrieved_data: null,
          confidence: cls.request_type_confidence,
        };
      }
      pokemonNames = ragResults;
    } else {
      pokemonNames = recallNames(userInput);
    }
  }

  // ── Generation exceeded? (JEV signal, no local evidence) ─
  // Only reached when the deterministic scope guard found nothing and
  // no local name matched — i.e. the model suspects Gen 4+ but we have
  // no name to point at. Give a generic out-of-range message.
  if (cls.is_gen_exceeded > 0.6 && pokemonNames.length === 0) {
    return {
      route: 'generation_exceeded',
      reason: 'gen_exceeded_model_signal',
      clarification_question:
        `抱歉，该宝可梦可能超出了当前系统支持的范围（仅支持${config.scope.generations}，` +
        `全国图鉴 #${pad3(config.scope.minId)}-${pad3(config.scope.maxId)}）。`,
      pokemon_names: pokemonNames,
      retrieved_data: null,
      confidence: cls.request_type_confidence,
    };
  }

  // ── Route by request type ────────────────────────────────
  const routeType = cls.is_comparison > 0.5 ? 'compare' : cls.request_type;

  // 捕捉/获得意图 + 宝可梦名 → 强制 location 路由
  //（JEV 常把「雷吉斯奇鲁在哪抓」误分为 identify；obtain 数据比 LLM 编的准）
  if (strictNames.length && /在哪儿抓|在哪抓|哪里抓|怎么抓|如何抓|哪里能抓|怎么获得|如何获得|在哪获得|哪里捉|捕捉地点|获得方式/.test(userInput)) {
    return await routeLocation(strictNames, userInput, cls);
  }

  switch (routeType) {
    case 'compare':
      return await routeCompare(pokemonNames, userInput, cls);
    case 'location':
      return await routeLocation(pokemonNames, userInput, cls);
    case 'identify':
    default:
      return await routeIdentify(pokemonNames, userInput, cls);
  }
}

// ── Route: Identify ──────────────────────────────────────────
async function routeIdentify(names, userInput, cls) {
  let primary = null;
  let candidates = [];

  if (names.length > 0) {
    // Try exact match first
    primary = dataset.findPokemon(names[0]);
    if (!primary) {
      // Fuzzy search with typo tolerance
      candidates = dataset.fuzzySearch(userInput, 5);
      // If fuzzy search fails, try vector RAG semantic recall
      if (candidates.length === 0) {
        candidates = vectorRag.search(userInput, 5);
      }
      if (candidates.length > 0) {
        primary = candidates[0];
      }
    }
  } else {
    // No name found — try feature-based search
    // Phase 1: keyword-based fuzzy search
    candidates = dataset.fuzzySearch(userInput, 5);
    // Phase 2: vector RAG semantic recall (if fuzzy search returns few results)
    if (candidates.length < 2) {
      const ragResults = vectorRag.search(userInput, 5);
      // Merge results, dedup by no
      const seen = new Set(candidates.map(p => p.no));
      for (const r of ragResults) {
        if (!seen.has(r.no)) {
          candidates.push(r);
          seen.add(r.no);
        }
      }
    }
    if (candidates.length > 0) {
      primary = candidates[0];
    }
  }

  return {
    route: 'identify',
    pokemon_names: names,
    retrieved_data: {
      primary,
      secondary: null,
      candidates: candidates.length > 0 ? candidates.slice(0, 5) : [],
      type_chart: null,
      location_data: primary ? dataset.getLocation(primary.name) : null,
    },
    confidence: cls.request_type_confidence,
  };
}

// ── Route: Compare ───────────────────────────────────────────
async function routeCompare(names, userInput, cls) {
  const p1 = names[0] ? dataset.findPokemon(names[0]) : null;
  const p2 = names[1] ? dataset.findPokemon(names[1]) : null;

  // If names not directly matched, try parsing "A vs B" pattern
  let finalP1 = p1;
  let finalP2 = p2;
  if (!finalP1 || !finalP2) {
    const vsParts = parseVsPattern(userInput);
    if (vsParts) {
      finalP1 = finalP1 || dataset.findPokemon(vsParts[0]) ||
        (dataset.fuzzySearch(vsParts[0], 1)[0]) || null;
      finalP2 = finalP2 || dataset.findPokemon(vsParts[1]) ||
        (dataset.fuzzySearch(vsParts[1], 1)[0]) || null;
    }
  }

  // The comparison builder is the single source of truth for "A vs B" —
  // both this route and POST /api/compare call it, so the chat answer and the
  // front-end's compare panel can never disagree.
  const cmp = (finalP1 && finalP2) ? comparison.build(finalP1, finalP2) : null;

  return {
    route: 'compare',
    pokemon_names: names,
    retrieved_data: {
      primary: finalP1,
      secondary: finalP2,
      candidates: [],
      type_chart: cmp?.ok ? cmp.effectiveness : (finalP1 && finalP2
        ? dataset.getTypeEffectiveness(finalP1, finalP2)
        : null),
      comparison: cmp,
      location_data: null,
    },
    confidence: cls.request_type_confidence,
  };
}

// ── Route: Location ──────────────────────────────────────────
async function routeLocation(names, userInput, cls) {
  const primary = names.length > 0 ? dataset.findPokemon(names[0]) : null;
  const locData = primary ? dataset.getLocation(primary.name) : null;
  // 附攻略图（如雷吉洛克→三神柱捕捉.jpg）
  const guideImages = dataset.findGuideImages(userInput + ' ' + (primary?.name || ''));

  return {
    route: 'location',
    pokemon_names: names,
    retrieved_data: {
      primary,
      secondary: null,
      candidates: [],
      type_chart: null,
      location_data: locData,
      guide_images: guideImages,
    },
    confidence: cls.request_type_confidence,
  };
}

// ── 知识库查询（道具/技能/性格/特性/剧情/商店）─────────────
// 绿宝石386 扩展：识别非宝可梦的游戏知识查询，路由到知识库答案。

const KB_KEYWORDS = {
  item: /道具|物品|球|药|喷雾|糖果|树果|果实|进化石|携带|邮件|机器|石头|护符|符|卡片|碎片|鳞|珠|眼镜|帽子|带子|披风|爪子|羽毛|角|牙|钩子|乐器|乐器|烟|香|钥匙|代币|壳|沙子|泥土|矿物|化石/i,
  skill: /技能|招式|绝招|TM|HM|秘传机|技能机|威力|命中|PP值|攻击招式|学什么招|怎么学|能学/i,
  nature: /性格|个体值|努力值|性格修正|什么性格/i,
  species: /特性|隐藏特性|梦特性|能力特性/i,
  evolution: /怎么进化|如何进化|进化成|进化为|进化表|几级进化|什么时候进化|进化条件|退化|进化链/i,
  breeding: /生蛋|繁殖|孵蛋|孵出|饲育屋|饲养屋|遗传|蛋群|蛋组/i,
  story: /剧情|流程|攻略|道馆|徽章|四大天王|冠军|联盟|第几章|章节|主线|任务|怎么过|通关/i,
  shop: /商店|购买|卖|在哪买|哪里买|出售/i,
};

function detectKnowledgeQuery(userInput) {
  const s = String(userInput || '').trim();
  if (!s) return null;

  // 0. 组合别名（三神柱/御三家等）→ 群体查询，优先级最高（避免被单只解析截胡）
  const group = dataset.findGroupAlias(s);
  if (group && /在哪儿|哪里|怎么抓|如何抓|捕捉|获得|在哪|是谁|哪些|介绍|攻略|分布/.test(s)) {
    return { type: 'group', group };
  }

  // 0.5 进化查询（在实体直查之前，避免「皮卡丘怎么进化」被判成普通宝可梦查询）
  if (KB_KEYWORDS.evolution.test(s)) {
    // 从文本中提取宝可梦（官方名/别名/编号）
    const names = extractPokemonNames(s);
    let target = names.length ? names[0] : null;
    // 宽松回退：2 字名（如「伊布」）接中文问句时会被整词校验误杀，
    // 去掉进化疑问词后再查一次
    if (!target) {
      const stripped = s.replace(KB_KEYWORDS.evolution, '').replace(/[？?的了请告诉我想知道吧呢]/g, '').trim();
      if (stripped && dataset.findPokemon(stripped)) target = stripped;
    }
    if (target) return { type: 'evolution', pokemon: target };
    if (/进化表|进化链/.test(s)) return { type: 'evolution', pokemon: null };
  }

  // 0.6 繁殖/生蛋查询
  if (KB_KEYWORDS.breeding.test(s)) {
    return { type: 'breeding' };
  }

  // 0.7 商店/购买意图（在哪买/哪里买/商店）——优先于道具直查，否则「超级球在哪买」会返回道具条目
  if (KB_KEYWORDS.shop.test(s) && /在哪买|哪里买|哪里有卖|在哪买|何处买|商店|出售|购买/.test(s)) {
    const shopsD = dataset.getShopsDetail().towns || {};
    let town = null;
    for (const t of Object.keys(shopsD)) {
      const core = t.replace(/市$/, '');
      if (s.includes(t) || (core.length >= 2 && s.includes(core))) { town = t; break; }
    }
    if (town) return { type: 'shop', town };
    const itemNames = Object.values(dataset.getItems()).map((v) => v.cn).filter(Boolean);
    const found = itemNames.find((n) => n.length >= 2 && s.includes(n));
    if (found) return { type: 'shop', item: found };
  }

  // 先尝试直接精确匹配某个已知实体（道具/技能/性格/特性名）
  const directItem = dataset.findItem(s);
  if (directItem) return { type: 'item', entity: directItem };

  const directSkill = dataset.findSkill(s);
  if (directSkill) return { type: 'skill', entity: directSkill };

  const directNature = dataset.findNature(s);
  if (directNature) return { type: 'nature', entity: directNature };

  const directSpecies = dataset.findSpeciesCn(s);
  if (directSpecies) return { type: 'species', entity: directSpecies };

  // 再按关键词分类，尝试在文本中提取实体
  // 1. 剧情/道馆查询（无需实体，直接给主线）
  if (KB_KEYWORDS.story.test(s) && !/宝可梦|精灵|皮卡丘|喷火龙|水箭龟|妙蛙/.test(s)) {
    // 提取道馆序号
    const gymMatch = s.match(/第([一二三四五六七八1-8])[个]?道馆|([一二三四五六七八1-8])号?道馆/);
    return { type: 'story', gym: gymMatch ? (gymMatch[1] || gymMatch[2]) : null };
  }

  // 2. 道具查询：文本里包含道具关键词
  if (KB_KEYWORDS.item.test(s)) {
    const item = findEntityInText(s, 'item');
    if (item) return { type: 'item', entity: item };
  }

  // 3. 技能查询
  if (KB_KEYWORDS.skill.test(s)) {
    const skill = findEntityInText(s, 'skill');
    if (skill) return { type: 'skill', entity: skill };
  }

  // 4. 性格查询（无具体性格名时返回性格列表）
  if (KB_KEYWORDS.nature.test(s)) {
    const nature = findEntityInText(s, 'nature');
    return { type: 'nature', entity: nature };
  }

  // 5. 特性查询
  if (KB_KEYWORDS.species.test(s)) {
    const sp = findEntityInText(s, 'species');
    return { type: 'species', entity: sp };
  }

  // 6. 商店查询（哪个城镇卖什么）
  if (KB_KEYWORDS.shop.test(s)) {
    const shops = dataset.getShopsDetail().towns || {};
    let town = null;
    for (const t of Object.keys(shops)) {
      const core = t.replace(/市$/, '');   // 「天元市」/「天元」都能匹配
      if (s.includes(t) || (core.length >= 2 && s.includes(core))) { town = t; break; }
    }
    if (town) return { type: 'shop', town };
    // 没有具体城镇：问某道具在哪买 → 扫全部城镇
    const itemNames = Object.values(dataset.getItems()).map((v) => v.cn);
    const found = itemNames.find((n) => n && n.length >= 2 && s.includes(n));
    if (found) return { type: 'shop', item: found };
    return { type: 'shop', town: null };
  }

  return null;
}

/** 在文本里扫描已知实体（道具/技能/性格/特性），返回最长匹配 */
function findEntityInText(text, type) {
  let table = null, finder = null;
  if (type === 'item') { table = dataset.getItems(); finder = (v) => v.cn; }
  else if (type === 'skill') { table = dataset.getSkills(); finder = (v) => v.cn; }
  else if (type === 'nature') { table = dataset.getNatures(); finder = (v) => v.cn; }
  else if (type === 'species') { table = dataset.getSpeciesCn(); finder = (v) => v.cn; }
  if (!table) return null;

  let best = null;
  for (const id of Object.keys(table)) {
    const name = finder(table[id]);
    if (!name || name.length < 2) continue;
    if (text.includes(name)) {
      if (!best || name.length > best.cn.length) best = { id: +id, ...table[id] };
    }
  }
  return best;
}

function buildKnowledgeAnswer(hit, confidence) {
  const route = 'knowledge';
  const kb = { type: hit.type };

  if (hit.type === 'story') {
    const story = dataset.getStory();
    const gyms = story.gyms || [];
    const storyline = story.storyline || [];
    if (hit.gym) {
      const idx = parseGymOrder(hit.gym);
      const gym = gyms[idx - 1];
      if (gym) {
        kb.gym = gym;
        return {
          route, reason: 'knowledge_gym', knowledge: kb,
          pokemon_names: [], retrieved_data: null, confidence,
        };
      }
    }
    kb.storyline = storyline.map((c) => ({ chapter: c.chapter, title: c.title }));
    kb.gyms = gyms;
    kb.elite_four = story.elite_four;
    kb.champion = story.champion;
    return {
      route, reason: 'knowledge_story', knowledge: kb,
      pokemon_names: [], retrieved_data: null, confidence,
    };
  }

  // 组合别名（三神柱等）：成员概览 + 获得方式 + 攻略图片
  if (hit.type === 'group') {
    const { alias, nos } = hit.group;
    kb.type = 'group';
    kb.alias = alias;
    kb.members = nos.map((no) => {
      const p = dataset.findPokemon(no);
      const loc = dataset.getLocation(String(no));
      return {
        no: String(no).padStart(3, '0'),
        name: p?.name || String(no),
        typeNames: p?.typeNames || [],
        obtain: loc?.obtain || null,
      };
    }).filter(Boolean);
    kb.images = dataset.findGuideImages(alias + ' ' + kb.members.map((m) => m.name).join(' '));
    return {
      route, reason: 'knowledge_group', knowledge: kb,
      pokemon_names: kb.members.map((m) => m.name), retrieved_data: null, confidence,
    };
  }

  // 进化查询：用 index.json 的权威 evolutionChain/evolutionDetail
  if (hit.type === 'evolution') {
    kb.type = 'evolution';
    if (hit.pokemon) {
      const p = dataset.findPokemon(hit.pokemon);
      if (p) {
        const det = p.evolutionDetail || {};
        kb.pokemon = {
          no: p.no, name: p.name,
          chain: p.evolutionChain || [],
          from: det.from || null,
          to: det.to || [],
          family: det.family || [],
        };
      } else {
        kb.pokemon = { name: hit.pokemon, chain: [], missing: true };
      }
    } else {
      kb.note = '请告诉我想查询哪只宝可梦的进化条件，例如「木守宫怎么进化」「伊布进化表」';
    }
    return {
      route, reason: 'knowledge_evolution', knowledge: kb,
      pokemon_names: kb.pokemon && !kb.pokemon.missing ? [kb.pokemon.name] : [], retrieved_data: null, confidence,
    };
  }

  // 繁殖/生蛋查询
  if (hit.type === 'breeding') {
    kb.type = 'breeding';
    const b = dataset.getBreeding();
    kb.eggMechanics = b.eggMechanics || null;
    kb.alphaTable = b.alphaTable || [];
    kb.ivInheritance = b.ivInheritance || null;
    return {
      route, reason: 'knowledge_breeding', knowledge: kb,
      pokemon_names: [], retrieved_data: null, confidence,
    };
  }

  // 商店查询
  if (hit.type === 'shop') {
    kb.type = 'shop';
    const towns = dataset.getShopsDetail().towns || {};
    if (hit.town) {
      kb.town = hit.town;
      kb.items = towns[hit.town] || [];
    } else if (hit.item) {
      kb.item = hit.item;
      kb.soldAt = [];
      for (const [t, items] of Object.entries(towns)) {
        if (items.some((it) => it.name === hit.item || (it.name + (it.desc || '')).includes(hit.item))) {
          const it = items.find((x) => x.name === hit.item);
          kb.soldAt.push({ town: t, desc: it?.desc || null });
        }
      }
    }
    return {
      route, reason: 'knowledge_shop', knowledge: kb,
      pokemon_names: [], retrieved_data: null, confidence,
    };
  }

  if (hit.entity) {
    kb.entity = hit.entity;
    return {
      route, reason: 'knowledge_' + hit.type, knowledge: kb,
      pokemon_names: [], retrieved_data: null, confidence,
    };
  }

  // 关键词命中但没找到具体实体 → 给列表
  if (hit.type === 'item') kb.list = Object.values(dataset.getItems()).map((v) => v.cn).slice(0, 50);
  if (hit.type === 'skill') kb.list = Object.values(dataset.getSkills()).map((v) => v.cn).slice(0, 50);
  if (hit.type === 'nature') kb.list = Object.values(dataset.getNatures()).map((v) => v.cn);
  if (hit.type === 'species') kb.list = Object.values(dataset.getSpeciesCn()).map((v) => v.cn).slice(0, 50);
  // 附攻略图（如「性格修正」→ 性格修正表.jpg）
  if (kb.list) kb.images = dataset.findGuideImages(kb.list.join(' ') + ' ' + (kb.type === 'nature' ? '性格修正' : ''));
  return {
    route, reason: 'knowledge_list', knowledge: kb,
    pokemon_names: [], retrieved_data: null, confidence,
  };
}

function parseGymOrder(s) {
  const map = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8 };
  if (map[s] !== undefined) return map[s];
  return parseInt(s, 10);
}

// ── Fallback: keyword-based classification ───────────────────
/**
 * Used when JEV is unavailable or returns a very low confidence. Because no
 * classifier has vetted the query, this path must decide for itself whether a
 * *recall* (fuzzy / semantic) is trustworthy enough to answer — see
 * `evidenceFor()` and config.thresholds.recallMinScore.
 */
function fallbackClassify(jevResult, userInput) {
  const names = extractPokemonNames(userInput);
  const fallback_reason = jevResult.error?.reason || 'unknown';

  // 知识库查询在 fallback 路径同样生效（JEV 挂掉时也能回答道具/剧情等）
  const kbHit = detectKnowledgeQuery(userInput);
  if (kbHit) {
    return { ...buildKnowledgeAnswer(kbHit, 0), fallback_reason };
  }

  // Deterministic scope guard comes first — it needs no model at all.
  const scopeHit = checkScope(names, userInput);
  if (scopeHit) {
    const hit = buildScopeExceeded(scopeHit);
    return { ...hit, reason: 'keyword_fallback_scope', fallback_reason };
  }

  const isCompare = /vs|VS|对比|比较|谁强|谁弱|pk/i.test(userInput);
  const isLocation = /在哪抓|怎么抓|怎么捉|捕捉|在哪获得|怎么获得|位置|在哪捉|在哪遇|在哪打|在哪捕/.test(userInput);

  let routeType = 'identify';
  if (isCompare) routeType = 'compare';
  else if (isLocation) routeType = 'location';

  // ── Compare: two names required ──────────────────────────
  if (routeType === 'compare') {
    let [a, b] = names;
    if (!a || !b) {
      const vs = parseVsPattern(userInput);
      if (vs) {
        a = a || comparison.resolve(vs[0])?.name;
        b = b || comparison.resolve(vs[1])?.name;
      }
    }
    const cmp = (a && b) ? comparison.build(a, b) : null;

    if (!cmp?.ok) {
      return {
        route: 'clarification',
        reason: 'compare_needs_two',
        fallback_reason,
        clarification_question:
          '要对比的话，请给出两只宝可梦的名称，例如「巨沼怪 vs 火焰鸡」或「蒜头王八 对比 老喷」。',
        pokemon_names: [a, b].filter(Boolean),
        retrieved_data: null,
        confidence: 0,
      };
    }

    return {
      route: 'compare',
      reason: 'keyword_fallback',
      fallback_reason,
      clarification_question: '',
      pokemon_names: [cmp.a.name, cmp.b.name],
      retrieved_data: {
        primary: comparison.resolve(cmp.a.name),
        secondary: comparison.resolve(cmp.b.name),
        candidates: [],
        type_chart: cmp.effectiveness,
        comparison: cmp,
        location_data: null,
      },
      confidence: 0,  // fallback mode — low confidence
    };
  }

  // ── Identify / location: one name required ───────────────
  let primary = names.length > 0 ? dataset.findPokemon(names[0]) : null;
  let candidates = [];

  if (!primary) {
    const evidence = evidenceFor(userInput);
    if (!evidence.accepted) {
      return {
        route: 'clarification',
        reason: 'low_evidence_fallback',
        fallback_reason,
        clarification_question:
          '我不太确定你指的是哪只宝可梦。可以试试：\n' +
          '· 直接输入名称或俗称（如「皮卡丘」「蒜头王八」「pikaqiu」）\n' +
          '· 描述特征（如「蓝色四条腿能喷水的乌龟」）\n' +
          '· 或上传一张图片让我识别',
        pokemon_names: [],
        retrieved_data: null,
        confidence: 0,
        recall_evidence: evidence.detail,
      };
    }
    primary = evidence.pokemon;
    candidates = evidence.candidates;
  }

  return {
    route: routeType,
    reason: 'keyword_fallback',
    fallback_reason,
    clarification_question: '',
    pokemon_names: names,
    retrieved_data: {
      primary,
      secondary: null,
      candidates,
      type_chart: null,
      location_data: primary ? dataset.getLocation(primary.name) : null,
      guide_images: primary ? dataset.findGuideImages(userInput + ' ' + primary.name) : [],
    },
    confidence: 0,  // fallback mode — low confidence
  };
}

/**
 * Decide whether a recall is trustworthy enough to answer with, on the
 * classifier-less path.
 *
 * Rule: one channel must clear `recallMinScore`; below that both the lexical
 * and the dense channel have to name the same Pokémon (two independent
 * methods agreeing is much stronger evidence than either alone). Pure dense
 * similarity is NOT usable as a gate — every query, including "怎么做红烧肉",
 * produces a normalised top score of 1.0.
 *
 * @returns {{accepted: boolean, pokemon: object|null, candidates: Array, detail: object}}
 */
function evidenceFor(userInput) {
  const fuzzy = dataset.fuzzySearch(userInput, 5);
  const rag = vectorRag.search(userInput, 5);
  const bestFuzzy = fuzzy[0] || null;
  const bestRag = rag[0] || null;

  const detail = {
    fuzzy: bestFuzzy ? { name: bestFuzzy.name, score: bestFuzzy._match_score } : null,
    semantic: bestRag ? { name: bestRag.name, score: bestRag._rag_score } : null,
  };

  const min = TH.recallMinScore ?? 0.5;
  const agreeMin = TH.recallAgreementScore ?? 0.3;

  if (bestFuzzy && bestFuzzy._match_score >= min) {
    return { accepted: true, pokemon: bestFuzzy, candidates: fuzzy, detail: { ...detail, rule: 'lexical_strong' } };
  }
  if (
    bestFuzzy && bestRag &&
    bestFuzzy.no === bestRag.no &&
    bestFuzzy._match_score >= agreeMin
  ) {
    return { accepted: true, pokemon: bestFuzzy, candidates: fuzzy, detail: { ...detail, rule: 'two_channel_agreement' } };
  }
  return { accepted: false, pokemon: null, candidates: [], detail: { ...detail, rule: 'insufficient' } };
}

// ── Helpers ──────────────────────────────────────────────────

/**
 * Extract Pokémon names from user text using the alias table + name index.
 * Scans for known names and aliases, returns standard names.
 * Uses the pre-built name index for O(1) lookups instead of scanning 493 entries.
 *
 * Results are ordered by **position in the text**, not by how they were
 * discovered — "巨沼怪 vs 火焰鸡" must yield [巨沼怪, 火焰鸡] so the compare
 * route renders A vs B in the order the user asked for.
 */
function extractPokemonNames(text) {
  const ni = dataset.getNameIndex();

  // Build a combined lookup: name/alias → standard name (cached)
  // Priority: real names > English/JP names > aliases > aliases.json
  if (!extractPokemonNames._lookup) {
    const lookup = {};
    // 1. Real Pokémon names (highest priority — aliases must NOT overwrite these)
    for (const [name, p] of Object.entries(ni.byName)) {
      lookup[name] = p.name;
    }
    // 2. English names
    for (const [enName, p] of Object.entries(ni.byEnName)) {
      if (!lookup[enName]) lookup[enName] = p.name;
    }
    // 3. Japanese names
    for (const [jpName, p] of Object.entries(ni.byJpName)) {
      if (!lookup[jpName]) lookup[jpName] = p.name;
    }
    // 4. Alias entries from index — don't overwrite real names
    for (const [alias, p] of Object.entries(ni.byAlias)) {
      if (!lookup[alias]) lookup[alias] = p.name;
    }
    // 5. Aliases from Pokémon's own aliases array
    for (const p of dataset.getIndex()) {
      for (const a of (p.aliases || [])) {
        const aLower = a.toLowerCase();
        if (!lookup[aLower]) lookup[aLower] = p.name;
      }
    }
    // 6. Aliases from aliases.json — don't overwrite existing entries
    for (const [alias, standard] of Object.entries(dataset.getAliases())) {
      const aLower = alias.toLowerCase();
      if (!lookup[aLower]) lookup[aLower] = standard;
    }
    extractPokemonNames._lookup = lookup;
    extractPokemonNames._keys = Object.keys(lookup).sort((a, b) => b.length - a.length);
  }

  const lookup = extractPokemonNames._lookup;
  const sortedKeys = extractPokemonNames._keys;
  const usedText = text.toLowerCase();

  // standard name → earliest character offset where it appears
  const hits = new Map();

  for (const key of sortedKeys) {
    // For very short Chinese aliases (≤2 CJK chars), only match as a whole word
    // to avoid false positives like "种子" matching inside "妙蛙种子"
    if (/^[\u4e00-\u9fff]{1,2}$/.test(key)) {
      const idx = usedText.indexOf(key);
      if (idx === -1) continue;
      const before = idx > 0 ? usedText[idx - 1] : ' ';
      const after = idx + key.length < usedText.length ? usedText[idx + key.length] : ' ';
      if (/[\u4e00-\u9fff]/.test(before) || /[\u4e00-\u9fff]/.test(after)) continue;
    }
    const idx = usedText.indexOf(key);
    if (idx === -1) continue;

    const standard = lookup[key];
    const prev = hits.get(standard);
    if (prev === undefined || idx < prev) hits.set(standard, idx);
  }

  return [...hits.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0], 'zh'))
    .map(([standard]) => standard);
}

/**
 * Parse "A vs B" or "A 对比 B" patterns from user input.
 */
function parseVsPattern(text) {
  const patterns = [
    /(.+?)\s*(?:vs|VS|对比|比较|谁强|谁弱)\s*(.+)/,
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) {
      return [m[1].trim(), m[2].trim()];
    }
  }
  return null;
}

/**
 * Bounded recall — used only when strict name extraction finds nothing and
 * the route still needs a guess (identify-style queries).
 *
 * Delegates the accept/reject decision to `evidenceFor()` so a weak recall
 * can never become an answer, whichever path reached it.
 *
 * @returns {string[]} 0 or 1 resolved standard names
 */
function recallNames(userInput) {
  const evidence = evidenceFor(userInput);
  return evidence.accepted && evidence.pokemon ? [evidence.pokemon.name] : [];
}

/**
 * Deterministic scope check — is the query about a Gen 4+ Pokémon?
 *
 * Two independent evidences, both code-level (no model guessing):
 *   1. Any extracted name that resolves to a local record whose number
 *      exceeds config.scope.maxId (mirror holds #001-#493)
 *   2. A Gen 4+ name appearing directly in the user's text
 *      (data/out_of_scope.json — covers #387-#1008)
 *
 * @returns {object|null} scope descriptor when out of range, else null
 */
function checkScope(pokemonNames, userInput) {
  for (const n of pokemonNames) {
    const s = dataset.resolveScope(n);
    if (s.found && !s.in_scope) return s;
  }

  const oos = dataset.findOutOfScope(userInput);
  if (oos) {
    return {
      found: true,
      in_scope: false,
      pokemon: null,
      name: oos.name,
      number: parseInt(oos.no, 10),
      generation: oos.gen,
    };
  }

  return null;
}

/**
 * Build the "out of supported range" routing result.
 */
function buildScopeExceeded(scope) {
  const who = scope.name
    ? `${scope.name}（No.${pad3(scope.number)}）属于第${genCn(scope.generation)}世代，`
    : '该宝可梦属于第四世代及以后，';

  return {
    route: 'generation_exceeded',
    reason: 'out_of_range',
    clarification_question:
      `抱歉，${who}超出了当前系统支持的范围。\n` +
      `本系统仅覆盖${config.scope.generations}的宝可梦，全国图鉴编号 ` +
      `#${pad3(config.scope.minId)}-${pad3(config.scope.maxId)}。\n` +
      `您可以查询这一范围内的任意宝可梦，或上传图片让我帮您识别。`,
    pokemon_names: scope.name ? [scope.name] : [],
    retrieved_data: null,
    confidence: 1,
  };
}

function pad3(n) {
  return String(n).padStart(3, '0');
}

const GEN_CN = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

function genCn(g) {
  return GEN_CN[g] || String(g);
}

module.exports = { route };
