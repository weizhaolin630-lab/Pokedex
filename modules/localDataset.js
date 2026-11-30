/**
 * Module 3: Local Dataset
 *
 * Loads and serves every local data file:
 *   - pokemon/index.json   493 fully-populated records (#001–#493 mirror;
 *                          answers are only served for #001–#386)
 *   - pokemon/aliases.json alias → official Chinese name (3900+ entries)
 *   - pokemon/pinyin.json  hanzi → toneless pinyin dictionary
 *   - pokemon/moves.json   level-up move list per Pokémon
 *   - type_chart.json      dense 18×18 effectiveness matrix
 *   - locations.json       capture routes (绿宝石386)
 *   - out_of_scope.json    Gen 4+ name table, for out-of-range messages
 *
 * Search is multi-channel (see fuzzySearch): exact/alias/EN/JP/TW surfaces,
 * pinyin full & initials, character n-grams, keyword fields and Levenshtein
 * typo tolerance — all in memory, zero network calls.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const pinyin = require('./pinyin');

// ── Lazy-loaded data ─────────────────────────────────────────
let _index = null;
let _aliases = null;
let _typeChart = null;
let _locations = null;
let _outOfScope = null;
let _moves = null;
let _nameIndex = null;
let _searchTerms = null;
let _items = null;
let _skills = null;
let _natures = null;
let _areas = null;
let _speciesCn = null;
let _story = null;
let _shops = null;
let _evolutions = null;
let _breeding = null;
let _shopsDetail = null;
let _storyDetail = null;
let _guideImages = null;
let _heldItems = null;
let _pokemonCn = null;

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(config.server.dataDir, rel), 'utf8'));

/**
 * 数据校正层 —— 修复 PokeAPI 上游 `pokemon_species.csv` 的 habitat/color 标注错误。
 *
 * PokeAPI 的 habitat_id 是社区维护数据，存在系统性错误：大量水系宝可梦被标成
 * urban，大量地面/钢/龙/火系被标成 sea（例如 盖欧卡=urban、固拉多=sea、沙漠蜻蜓=sea）。
 * 这些字段会进入嵌入语料（embeddings.documentText）与词法打分，错误标注直接导致
 * 「海里的神兽」命中固拉多而不是盖欧卡、「绿色的龙」命中沙漠蜻蜓而不是烈空坐。
 *
 * 校正策略（确定性、只改元数据，不引入数值事实）：
 *   1. 类型与栖息地矛盾时，按主类型重新推断栖息地；
 *   2. 少数无法用类型推断的（如神兽的颜色），用显式白名单覆盖。
 */

/** 主类型 → 合理栖息地（当现有 habitat 与类型明显矛盾时用于纠正） */
const TYPE_HABITAT = {
  water: 'sea', ice: 'sea',            // 水/冰系基本在水环境
  ground: 'rough-terrain', rock: 'rough-terrain',
  dragon: 'rough-terrain',             // 龙系多在崎岖/高空地带
  steel: 'mountain',
  fire: 'grassland', electric: 'urban',
  ghost: 'cave', dark: 'urban', psychic: 'urban',
  fighting: 'mountain', bug: 'forest', grass: 'forest',
  poison: 'grassland', normal: 'grassland', flying: 'mountain',
};
const HABITAT_CN = {
  cave: '洞窟', forest: '森林', grassland: '草原', mountain: '山地',
  'rough-terrain': '崎岖地带', sea: '海洋', urban: '城市',
  'waters-edge': '水边', rare: '稀有区域',
};

/** 显式覆盖白名单：类型推断也无法纠正的个案（主要是传说宝可梦的 color/habitat） */
const FIELD_PATCHES = {
  '146': { color: 'red', colorCn: '红' },                 // 火焰鸟 → 红/橙，不是 yellow
  '382': { habitat: 'sea', habitatCn: '海洋' },           // 盖欧卡（海皇牙）→ 海洋
  '383': { habitat: 'rough-terrain', habitatCn: '崎岖地带' }, // 固拉多（古拉顿）→ 陆地
  '384': { habitat: 'rough-terrain', habitatCn: '高空' }, // 烈空坐 → 天空
  '249': { habitat: 'sea', habitatCn: '海洋' },           // 洛奇亚（海神）→ 海洋
  '245': { habitat: 'waters-edge', habitatCn: '水边' },   // 水君 → 水边
  '330': { habitat: 'rough-terrain', habitatCn: '荒漠' }, // 沙漠蜻蜓 → 荒漠
  '329': { habitat: 'rough-terrain', habitatCn: '荒漠' }, // 超音波幼虫 → 荒漠
  '328': { habitat: 'rough-terrain', habitatCn: '荒漠' }, // 大颚蚁 → 荒漠
};

/** 追加别名/关键词：把玩家常用叫法映射到具体宝可梦（扩充召回语料） */
const EXTRA_ALIASES = {
  '146': ['火鸟', '火山鸟', '火焰鸟'],                    // 火焰鸟
  '382': ['海皇牙', '海洋神兽', '海神'],                  // 盖欧卡
  '383': ['古拉顿', '陆地神兽', '大地之神'],              // 固拉多
  '384': ['天空龙', '天空之神', '绿色神龙'],              // 烈空坐
  '094': ['鬼王', '紫胖子', '幽灵王'],                    // 耿鬼
  '149': ['快龙', '绿色巨龙'],                            // 快龙
};

/** 御三家（各代初始宝可梦）标签，供「水系御三家」这类查询命中 */
const STARTER_SETS = {
  1: ['草', '初代'], 4: ['火', '初代'], 7: ['水', '初代'],      // 关都
  152: ['草', '二代'], 155: ['火', '二代'], 158: ['水', '二代'], // 城都
  252: ['草', '三代'], 255: ['火', '三代'], 258: ['水', '三代'], // 丰缘
};

function applyFieldPatches(index) {
  if (!index || !Array.isArray(index) || index._patched) return index;

  for (const p of index) {
    const patch = FIELD_PATCHES[p.no];
    if (patch) {
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined && v !== null) p[k] = v;
      }
    }

    // 规则 1：类型与栖息地矛盾时按主类型纠正（只处理明确的矛盾，避免过度干预）
    if (p.types && p.types.length && p.habitat) {
      const expected = TYPE_HABITAT[p.types[0]];
      if (expected) {
        const hasWater = p.types.includes('water') || p.types.includes('ice');
        // 水系却在 urban 且非「城市主题」→ 纠正为 sea
        const waterWrongUrban = hasWater && p.habitat === 'urban';
        // 非水/冰系却在 sea → 纠正为主类型栖息地
        const nonWaterWrongSea = !hasWater && p.habitat === 'sea' && expected !== 'sea';
        if (waterWrongUrban) {
          p.habitat = 'sea'; p.habitatCn = '海洋';
        } else if (nonWaterWrongSea) {
          p.habitat = expected; p.habitatCn = HABITAT_CN[expected] || p.habitatCn;
        }
      }
    }

    // 御三家标签
    const set = STARTER_SETS[parseInt(p.no, 10)];
    if (set) p.starterInfo = { generation: set[1], element: set[0] };

    // 追加别名/关键词（扩充召回语料，不影响官方名称优先级）
    const extra = EXTRA_ALIASES[p.no];
    if (extra) {
      const cur = p.aliases || [];
      p.aliases = [...new Set([...cur, ...extra])];
    }
  }

  index._patched = true;
  return index;
}

function getIndex() {
  if (!_index) _index = applyFieldPatches(readJson(path.join('pokemon', 'index.json')));
  return _index;
}
function getAliases() {
  if (!_aliases) _aliases = readJson(path.join('pokemon', 'aliases.json'));
  return _aliases;
}
function getTypeChart() {
  if (!_typeChart) _typeChart = readJson('type_chart.json');
  return _typeChart;
}
function getLocations() {
  if (!_locations) _locations = readJson('locations.json');
  return _locations;
}
function getMoves() {
  if (!_moves) {
    try { _moves = readJson(path.join('pokemon', 'moves.json')); }
    catch { _moves = {}; }
  }
  return _moves;
}

// ── 绿宝石386 扩展数据（道具/技能/性格/地区/特性/剧情/商店）──
function getItems() {
  if (!_items) { try { _items = readJson('items.json'); } catch { _items = {}; } }
  return _items;
}
function getSkills() {
  if (!_skills) { try { _skills = readJson('skills.json'); } catch { _skills = {}; } }
  return _skills;
}
function getNatures() {
  if (!_natures) { try { _natures = readJson('natures.json'); } catch { _natures = {}; } }
  return _natures;
}
function getAreas() {
  if (!_areas) { try { _areas = readJson('areas.json'); } catch { _areas = {}; } }
  return _areas;
}
function getSpeciesCn() {
  if (!_speciesCn) { try { _speciesCn = readJson('species_cn.json'); } catch { _speciesCn = {}; } }
  return _speciesCn;
}
function getStory() {
  if (!_story) { try { _story = readJson('story.json'); } catch { _story = {}; } }
  return _story;
}
function getShops() {
  if (!_shops) { try { _shops = readJson('shops.json'); } catch { _shops = {}; } }
  return _shops;
}
function getHeldItems() {
  if (!_heldItems) { try { _heldItems = readJson('held_items.json'); } catch { _heldItems = {}; } }
  return _heldItems;
}
function getPokemonCn() {
  if (!_pokemonCn) { try { _pokemonCn = readJson('pokemon_cn.json'); } catch { _pokemonCn = {}; } }
  return _pokemonCn;
}
function getEvolutions() {
  if (!_evolutions) { try { _evolutions = readJson('evolutions.json'); } catch { _evolutions = { byNo: {} }; } }
  return _evolutions;
}
function getBreeding() {
  if (!_breeding) { try { _breeding = readJson('breeding.json'); } catch { _breeding = {}; } }
  return _breeding;
}
function getShopsDetail() {
  if (!_shopsDetail) { try { _shopsDetail = readJson('shops_detail.json'); } catch { _shopsDetail = { towns: {} }; } }
  return _shopsDetail;
}
function getStoryDetail() {
  if (!_storyDetail) { try { _storyDetail = readJson('story_detail.json'); } catch { _storyDetail = { chapters: [] }; } }
  return _storyDetail;
}
function getGuideImages() {
  if (!_guideImages) { try { _guideImages = readJson('guide_images.json'); } catch { _guideImages = { images: {}, groups: {} }; } }
  return _guideImages;
}

/** 按图片关键词取攻略图片（返回 [{url,title,alt}] 或 []） */
function findGuideImages(text) {
  const gi = getGuideImages();
  const out = [];
  for (const [kw, ids] of Object.entries(gi.groups || {})) {
    if (String(text).includes(kw)) {
      for (const id of ids) {
        const img = gi.images?.[id];
        if (img && !out.some(x => x.url === img.file)) {
          out.push({ url: (gi._meta?.base || '/guide/') + img.file, title: img.title, alt: img.alt });
        }
      }
    }
  }
  return out;
}

/** 组合别名（如「三神柱」→ 多只 PM 编号），用于把群体称呼解析成成员 */
const GROUP_ALIASES = {
  '三神柱': [377, 378, 379],
  '三圣柱': [377, 378, 379],
  '雷吉三柱': [377, 378, 379],
  '御三家': [1, 4, 7],
  '新御三家': [152, 155, 158],
  '拉帝亚斯': [381],
  '拉帝欧斯': [382],
  '水都守护': [381, 382],
  '双鹿三神': [377, 378, 379],
};
function findGroupAlias(text) {
  for (const [alias, nos] of Object.entries(GROUP_ALIASES)) {
    if (String(text).includes(alias)) return { alias, nos };
  }
  return null;
}

/** 查进化链：按编号或名字，返回 { no, name, evolvesTo: [...] } 或 null */
function findEvolution(nameOrId) {
  const evo = getEvolutions();
  const byNo = evo.byNo || {};
  let no = null, name = null;
  if (typeof nameOrId === 'number' || /^\d{1,3}$/.test(String(nameOrId))) {
    no = String(parseInt(nameOrId, 10)).padStart(3, '0');
  } else {
    const s = String(nameOrId || '').trim();
    // 直接名字匹配
    for (const k of Object.keys(byNo)) {
      if (byNo[k].name === s || s.startsWith(byNo[k].name)) { no = k; name = byNo[k].name; break; }
    }
    if (!no) {
      // 借助图鉴别名把名字翻译成编号
      const p = findPokemon(s);
      if (p) no = String(parseInt(p.no, 10)).padStart(3, '0');
    }
  }
  if (!no) return null;
  const e = byNo[no];
  if (!e) return null;
  return { no: parseInt(no, 10), name: e.name, evolvesTo: e.evolvesTo };
}

/** 查道具（按名字或编号），返回 {id, cn, jp, en, desc} */
function findItem(nameOrId) {
  const items = getItems();
  if (typeof nameOrId === 'number' || /^\d+$/.test(String(nameOrId))) {
    return items[parseInt(nameOrId, 10)] ? { id: parseInt(nameOrId, 10), ...items[parseInt(nameOrId, 10)] } : null;
  }
  const s = String(nameOrId).trim();
  for (const id of Object.keys(items)) {
    const it = items[id];
    if (it.cn === s || it.en === s.toUpperCase() || it.jp === s) return { id: +id, ...it };
  }
  return null;
}

/** 查技能（按名字或编号） */
function findSkill(nameOrId) {
  const skills = getSkills();
  if (typeof nameOrId === 'number' || /^\d+$/.test(String(nameOrId))) {
    return skills[parseInt(nameOrId, 10)] ? { id: parseInt(nameOrId, 10), ...skills[parseInt(nameOrId, 10)] } : null;
  }
  const s = String(nameOrId).trim();
  for (const id of Object.keys(skills)) {
    const sk = skills[id];
    if (sk.cn === s || sk.en === s.toUpperCase() || sk.jp === s) return { id: +id, ...sk };
  }
  return null;
}

/** 查性格（按名字或编号） */
function findNature(nameOrId) {
  const natures = getNatures();
  if (typeof nameOrId === 'number' || /^\d+$/.test(String(nameOrId))) {
    return natures[parseInt(nameOrId, 10)] ? { id: parseInt(nameOrId, 10), ...natures[parseInt(nameOrId, 10)] } : null;
  }
  const s = String(nameOrId).trim();
  for (const id of Object.keys(natures)) {
    const na = natures[id];
    if (na.cn === s || na.en === s.toUpperCase() || na.jp === s) return { id: +id, ...na };
  }
  return null;
}

/** 查地区（按名字或编号） */
function findArea(nameOrId) {
  const areas = getAreas();
  if (typeof nameOrId === 'number' || /^\d+$/.test(String(nameOrId))) {
    return areas[parseInt(nameOrId, 10)] ? { id: parseInt(nameOrId, 10), ...areas[parseInt(nameOrId, 10)] } : null;
  }
  const s = String(nameOrId).trim();
  for (const id of Object.keys(areas)) {
    const ar = areas[id];
    if (ar.cn === s || ar.en === s.toUpperCase() || ar.jp === s) return { id: +id, ...ar };
  }
  return null;
}

/** 查特性（按名字或编号） */
function findSpeciesCn(nameOrId) {
  const spec = getSpeciesCn();
  if (typeof nameOrId === 'number' || /^\d+$/.test(String(nameOrId))) {
    return spec[parseInt(nameOrId, 10)] ? { id: parseInt(nameOrId, 10), ...spec[parseInt(nameOrId, 10)] } : null;
  }
  const s = String(nameOrId).trim();
  for (const id of Object.keys(spec)) {
    const sp = spec[id];
    if (sp.cn === s || sp.en === s.toUpperCase() || sp.jp === s) return { id: +id, ...sp };
  }
  return null;
}

/** Gen 4+ name table (#387+), used only to produce precise out-of-range messages. */
function getOutOfScope() {
  if (!_outOfScope) {
    const doc = readJson('out_of_scope.json');
    _outOfScope = (doc.names || []).slice().sort((a, b) => b.name.length - a.name.length);
  }
  return _outOfScope;
}

// ── Pre-built lookup tables ──────────────────────────────────
function getNameIndex() {
  if (_nameIndex) return _nameIndex;
  const index = getIndex();
  const aliases = getAliases();

  const ni = {
    byName: {}, byEnName: {}, byJpName: {}, byTwName: {}, byNo: {},
    byAlias: {}, allNames: [],
  };

  for (const p of index) {
    ni.byName[p.name] = p;
    ni.byNo[p.no] = p;
    if (p.enName) ni.byEnName[p.enName.toLowerCase()] = p;
    if (p.jpName) ni.byJpName[p.jpName] = p;
    if (p.twName) ni.byTwName[p.twName] = p;
    for (const a of p.aliases || []) if (!ni.byAlias[a]) ni.byAlias[a] = p;

    ni.allNames.push({ name: p.name.toLowerCase(), type: 'cn', pokemon: p });
    if (p.enName) ni.allNames.push({ name: p.enName.toLowerCase(), type: 'en', pokemon: p });
    if (p.jpName) ni.allNames.push({ name: p.jpName, type: 'jp', pokemon: p });
    if (p.twName) ni.allNames.push({ name: p.twName, type: 'tw', pokemon: p });
    for (const a of p.aliases || []) ni.allNames.push({ name: a.toLowerCase(), type: 'alias', pokemon: p });
  }

  for (const [alias, standard] of Object.entries(aliases)) {
    if (ni.byAlias[alias]) continue;
    const p = ni.byName[standard];
    if (!p) continue;
    ni.byAlias[alias] = p;
    ni.allNames.push({ name: alias.toLowerCase(), type: 'alias', pokemon: p });
  }

  _nameIndex = ni;
  return ni;
}

/** Per-record searchable material, computed once. */
function getSearchTerms() {
  if (_searchTerms) return _searchTerms;
  const index = getIndex();
  const aliases = getAliases();

  // Reverse index of the flat alias table (name → alias keys). A record's own
  // `aliases` array is capped at 10 entries when the dataset is built, so the
  // flat table holds curated nicknames the array had to drop — e.g. 水狗 →
  // 巨沼怪 lives only in aliases.json. Searching the array alone lost them.
  const aliasByTarget = new Map();
  for (const [alias, standard] of Object.entries(aliases)) {
    if (!aliasByTarget.has(standard)) aliasByTarget.set(standard, []);
    aliasByTarget.get(standard).push(alias);
  }

  _searchTerms = new Map();

  for (const p of index) {
    const aliasList = [...new Set([
      ...(p.aliases || []),
      ...(aliasByTarget.get(p.name) || []),
    ])];

    const keyParts = [
      p.name, p.enName, p.jpName, p.twName, p.romaji,
      ...aliasList,
      p.genus, p.genusEn,
      ...(p.typeNames || []), ...(p.types || []),
      p.colorCn, p.color, p.shapeCn, p.habitatCn,
      ...(p.eggGroups || []),
      ...(p.abilityList || []).map((a) => a.nameCn),
      ...(p.signatureMoves || []),
      // 御三家派生关键词：让「水系御三家」「初代御三家」在词法通道也能命中
      ...(p.starterInfo ? ['御三家', `${p.starterInfo.element}系御三家`, `${p.starterInfo.generation}御三家`] : []),
    ].filter(Boolean);

    const keyText = keyParts.join(' ').toLowerCase();
    const detail = [p.entry, p.categoryEn, p.strategy].filter(Boolean).join(' ').toLowerCase();

    _searchTerms.set(p.no, {
      aliasList,
      keyText,
      detail,
      bigrams: bigramsOf(keyText.replace(/[^\u4e00-\u9fff a-z0-9]/g, '')),
    });
  }
  return _searchTerms;
}

// ── Text helpers ─────────────────────────────────────────────
function bigramsOf(text) {
  const out = new Set();
  const cn = text.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cn) for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2));
  for (const w of text.match(/[a-z0-9]{3,}/g) || []) out.add(w);
  return out;
}

function levenshtein(a, b) {
  a = String(a).toLowerCase(); b = String(b).toLowerCase();
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

/** Normalised similarity 0..1 derived from edit distance. */
const similar = (a, b) => {
  const d = levenshtein(a, b);
  return 1 - d / Math.max(String(a).length, String(b).length, 1);
};

const STRIP_NOISE = /在哪抓|怎么抓|怎么捉|捕捉路线|在哪里抓|在哪获得|怎么获得|怎么进化|进化成什么|捕捉|路线|位置|攻略|属性|种族值|对战|培育|配招|在哪|图鉴|资料|介绍|是什么|怎么样|多少|厉害吗|强吗|吗|呢|的|请问|帮我|我想|一下/g;

function normalizeQuery(q) {
  return String(q || '')
    .toLowerCase()
    .replace(STRIP_NOISE, ' ')
    .replace(/[\s,，、。.!！?？·\-_]+/g, ' ')
    .trim();
}

// ── Lookup ───────────────────────────────────────────────────
/**
 * Resolve a name / alias / number to a record.
 * @param {string} query
 * @returns {object|null}
 */
function findPokemon(query) {
  if (!query) return null;
  const ni = getNameIndex();
  const aliases = getAliases();
  const clean = normalizeQuery(query);
  const compact = clean.replace(/\s+/g, '');

  const tryKeys = [compact, clean, String(query).trim().toLowerCase()];

  for (const k of tryKeys) {
    if (!k) continue;
    const p = ni.byName[k] || ni.byEnName[k] || ni.byJpName[k] || ni.byTwName[k]
      || ni.byNo[k] || ni.byNo[k.padStart(3, '0')]
      || ni.byAlias[k] || (aliases[k] ? ni.byName[aliases[k]] : null);
    if (p) return p;
  }

  // partial match (name contains query or vice versa)
  for (const k of tryKeys) {
    if (!k || k.length < 2) continue;
    const hit = getIndex().find((p) => p.name.includes(k) || k.includes(p.name));
    if (hit) return hit;
    const en = getIndex().find((p) => p.enName && p.enName.toLowerCase().includes(k));
    if (en) return en;
    const aliasHit = getIndex().find((p) => (p.aliases || []).some((a) => a.toLowerCase().includes(k)));
    if (aliasHit) return aliasHit;
  }
  return null;
}

function generationOf(num) {
  if (num <= 151) return 1;
  if (num <= 251) return 2;
  if (num <= 386) return 3;
  if (num <= 493) return 4;
  if (num <= 649) return 5;
  if (num <= 721) return 6;
  if (num <= 809) return 7;
  if (num <= 905) return 8;
  return 9;
}

/** Scan free text for a Gen 4+ name (longest match first). */
function findOutOfScope(text) {
  if (!text) return null;
  const lower = String(text).toLowerCase();
  for (const entry of getOutOfScope()) {
    if (lower.includes(entry.name.toLowerCase())) return entry;
  }
  return null;
}

/** Deterministic scope resolution — the authoritative boundary check. */
function resolveScope(query) {
  const p = findPokemon(query);
  if (p) {
    const num = parseInt(p.no, 10);
    return {
      found: true,
      in_scope: num >= config.scope.minId && num <= config.scope.maxId,
      pokemon: p, name: p.name, number: num, generation: generationOf(num),
    };
  }
  const oos = findOutOfScope(query);
  if (oos) {
    return {
      found: true, in_scope: false, pokemon: null,
      name: oos.name, number: parseInt(oos.no, 10), generation: oos.gen,
    };
  }
  return { found: false, in_scope: false, pokemon: null };
}

// ── Multi-channel fuzzy search ───────────────────────────────
/**
 * Rank the whole dex against a free-text query.
 *
 * Channels (each contributes independently, results are combined by taking
 * the best channel plus a small agreement bonus):
 *   1 exact name / EN / JP / TW / alias / number
 *   2 substring on the same surfaces
 *   3 pinyin — full spelling and initials
 *   4 character-bigram overlap against key fields
 *   5 keyword fields (type / colour / shape / habitat / egg group)
 *   6 Levenshtein typo tolerance (CN and EN)
 *
 * @param {string} query
 * @param {number} limit
 * @returns {Array} records, best first, each annotated with `_match_score`
 */
function fuzzySearch(query, limit = 5) {
  if (!query) return [];
  const index = getIndex();
  const terms = getSearchTerms();
  const ni = getNameIndex();
  const raw = String(query).trim().toLowerCase();
  const clean = normalizeQuery(query);
  const compact = clean.replace(/\s+/g, '');
  const qBigrams = bigramsOf(compact);
  const pyQuery = compact.replace(/[^a-z0-9]/g, '');
  // Pinyin initials are an extremely loose signal — "xyz" is a legitimate
  // abbreviation of 象牙猪, but it also matched inside the nonsense string
  // "不存在xyz" (fuzzySearch gave it 0.86). Initials are therefore only
  // trusted when the query itself is essentially all-latin; in a mixed query
  // the latin fragment is far more likely to be a typo than an abbreviation.
  const hasCjk = /[\u4e00-\u9fff]/.test(compact);
  const allowInitials = !hasCjk;

  const results = [];

  for (const p of index) {
    const t = terms.get(p.no);
    const hits = [];
    let score = 0;
    const bump = (v) => { if (v > score) score = v; };

    const name = p.name.toLowerCase();
    const en = (p.enName || '').toLowerCase();
    const jp = p.jpName || '';
    const tw = (p.twName || '').toLowerCase();
    const aliasList = (t.aliasList || []).map((a) => a.toLowerCase());

    // 1 + 2 — surface forms
    if (compact === name || compact === en || compact === jp.toLowerCase() || compact === tw) bump(1.0);
    else if (compact === p.no || compact === String(parseInt(p.no, 10))) bump(1.0);
    else if (aliasList.includes(compact)) bump(0.96);
    else if (name.startsWith(compact) || en.startsWith(compact)) bump(0.9);
    else if (compact.length >= 2 && (name.includes(compact) || en.includes(compact))) bump(0.82);
    // Substring against aliases. Short aliases ("xyz" for 象牙猪, "老喷" for
    // 喷火龙) must match the WHOLE query — otherwise any sentence that happens
    // to contain those three letters "recalls" a Pokémon.
    else if (compact.length >= 2 && aliasList.some((a) => {
      if (!a) return false;
      const short = /^[\u4e00-\u9fff]{1,2}$/.test(a) || /^[a-z0-9]{1,3}$/.test(a);
      return short ? a === compact : (a.includes(compact) || compact.includes(a));
    })) bump(0.74);
    else if (compact.length >= 3 && t.keyText.includes(compact)) bump(0.5);

    if (score >= 0.9) { results.push({ p, score }); continue; }

    // 3 — pinyin
    if (pyQuery.length >= 2 && /[a-z]/.test(pyQuery)) {
      const pyHits = pinyin.lookup(pyQuery, index);
      const mine = pyHits.find((h) => h.name === p.name);
      if (mine && (mine.kind === 'full' || allowInitials)) {
        const v = mine.exact ? (mine.kind === 'full' ? 0.88 : 0.82) : 0.6;
        bump(v);
        hits.push('pinyin');
      }
    }

    // 4 — bigram overlap
    if (qBigrams.size && t.bigrams.size) {
      let shared = 0;
      for (const bg of qBigrams) if (t.bigrams.has(bg)) shared++;
      if (shared) {
        const cover = shared / qBigrams.size;
        const dice = (2 * shared) / (qBigrams.size + t.bigrams.size);
        bump(Math.min(0.8, 0.55 * cover + 0.6 * dice));
        hits.push('bigram');
      }
    }

    // 5 — keyword fields
    const kw = [
      ...(p.typeNames || []), ...(p.types || []),
      p.colorCn, p.color, p.shapeCn, p.habitatCn, p.genus,
      ...(p.eggGroups || []), ...(p.abilityList || []).map((a) => a.nameCn),
    ].filter(Boolean).map((s) => String(s).toLowerCase());
    const kwHit = kw.filter((k) => k && (compact.includes(k) || k.includes(compact))).length;
    if (kwHit) { bump(Math.min(0.55, 0.3 + 0.08 * kwHit)); hits.push('keyword'); }

    // 6 — typo tolerance
    if (compact.length >= 2) {
      for (const entry of ni.allNames) {
        if (entry.pokemon.no !== p.no) continue;
        const cand = entry.name;
        if (Math.abs(cand.length - compact.length) > 2) continue;
        if (cand.includes(compact) || compact.includes(cand)) continue;
        const sim = similar(compact, cand);
        const floor = entry.type === 'en' ? 0.7 : 0.62;
        if (sim >= floor) {
          bump(Math.min(0.72, 0.5 + sim * 0.25));
          hits.push('typo');
        }
      }
    }

    // entry-text substring is a weak signal, checked last
    if (!score && compact.length >= 2 && t.detail.includes(compact)) bump(0.28);

    if (score > 0) results.push({ p, score: score + Math.min(0.08, 0.02 * hits.length) });
  }

  results.sort((a, b) => b.score - a.score || parseInt(a.p.no, 10) - parseInt(b.p.no, 10));
  return results
    .slice(0, limit)
    .map((r) => ({ ...r.p, _match_score: +r.score.toFixed(3) }));
}

// ── Type effectiveness ───────────────────────────────────────
const TYPE_INFO = () => getTypeChart();

const typeCn = (t) => TYPE_INFO().type_names?.[t] || t;

function multiplierBetween(atkTypes, defTypes) {
  const chart = TYPE_INFO().chart;
  let m = 1;
  for (const a of atkTypes) {
    for (const d of defTypes) {
      m *= chart[a]?.[d] ?? 1;
    }
  }
  return m;
}

function labelFor(m) {
  if (m === 0) return '无效';
  if (m >= 4) return '效果绝佳(4x)';
  if (m >= 2) return '效果绝佳';
  if (m <= 0.25) return '效果不佳(0.25x)';
  if (m <= 0.5) return '效果不佳';
  return '正常';
}

/**
 * Defence profile of a Pokémon (single or dual type).
 * @param {object|string} pokemonOrName
 */
function defenceProfileOf(pokemonOrName) {
  const p = typeof pokemonOrName === 'string' ? findPokemon(pokemonOrName) : pokemonOrName;
  const types = p?.types || [];
  if (!types.length) return null;

  const chart = TYPE_INFO().chart;
  const buckets = { immune: [], quadResist: [], resist: [], neutral: [], weak: [], quadWeak: [] };
  const detail = {};

  for (const atk of Object.keys(chart)) {
    const m = multiplierBetween([atk], types);
    detail[atk] = m;
    const key = m === 0 ? 'immune' : m === 0.25 ? 'quadResist' : m === 0.5 ? 'resist'
      : m === 1 ? 'neutral' : m === 2 ? 'weak' : 'quadWeak';
    buckets[key].push(atk);
  }
  return { types, ...buckets, detail };
}

/**
 * Effectiveness in both directions between two Pokémon.
 * Keeps the legacy `attacker_to_defender` / `defender_to_attacker` shape
 * (used by the formatter and the front-end) and adds aggregated verdicts.
 */
function getTypeEffectiveness(attacker, defender) {
  const pairs = (a, b) => {
    const out = [];
    for (const atk of a?.types || []) {
      for (const def of b?.types || []) {
        const m = multiplierBetween([atk], [def]);
        out.push({
          attacker_type: atk, defender_type: def, multiplier: m, label: labelFor(m),
          attacker_type_cn: typeCn(atk), defender_type_cn: typeCn(def),
        });
      }
    }
    return out;
  };

  const forward = pairs(attacker, defender);
  const backward = pairs(defender, attacker);

  const fullForward = multiplierBetween(attacker?.types || [], defender?.types || []);
  const fullBackward = multiplierBetween(defender?.types || [], attacker?.types || []);

  const summary = forward.length
    ? forward.map((r) => `${r.attacker_type_cn}→${r.defender_type_cn}: ${r.multiplier}x (${r.label})`).join('; ')
    : '属性之间无特殊克制关系';

  return {
    attacker_to_defender: forward,
    defender_to_attacker: backward,
    // Aggregated: full-type products are what actually multiply damage
    forward_multiplier: fullForward,
    backward_multiplier: fullBackward,
    forward_label: labelFor(fullForward),
    backward_label: labelFor(fullBackward),
    summary,
    defence: { primary: defenceProfileOf(attacker), secondary: defenceProfileOf(defender) },
    verdict: fullForward > fullBackward
      ? `${attacker?.name || '前者'}的招式打${defender?.name || '后者'}更疼（${fullForward}x vs ${fullBackward}x）`
      : fullBackward > fullForward
        ? `${defender?.name || '后者'}的招式打${attacker?.name || '前者'}更疼（${fullBackward}x vs ${fullForward}x）`
        : `双方互相打击的倍率相当（${fullForward}x）`,
  };
}

function getLocation(name) {
  const locations = getLocations();
  let loc = locations[name] || null;
  // 译名差异兜底：按名字查不到时，用宝可梦编号（#no）精确匹配
  if (!loc) {
    const p = findPokemon(name);
    if (p) loc = locations['#' + p.no] || null;
  }
  if (!loc) return null;
  // Normalise the shape so every route carries a `screenshot` field even when
  // one is not bundled. Real capture-location screenshots aren't shipped (GBA);
  // set loc.screenshot to a served path to attach one.
  return { ...loc, screenshot: loc.screenshot || null };
}

// ── Sprite resolution ────────────────────────────────────────
// index.json stores the upstream GitHub artwork URL, which needs the network.
// fetchSprites.js mirrored all 493 official sprites into data/raw/sprites, so
// prefer the local copy — that is what keeps the UI fully offline-capable.
const SPRITE_DIR = path.join(config.server.dataDir, 'raw', 'sprites');

function spriteLocal(no) {
  const n = parseInt(no, 10);
  if (!Number.isFinite(n)) return null;
  const file = path.join(SPRITE_DIR, `${n}.png`);
  return fs.existsSync(file) ? `/sprites/${n}.png` : null;
}

/** Best available sprite URL for a record (local mirror first). */
function spriteUrl(pokemonOrNo) {
  const p = typeof pokemonOrNo === 'object' ? pokemonOrNo : null;
  const no = p ? p.no : pokemonOrNo;
  return spriteLocal(no) || p?.sprite || null;
}

/** Absolute filesystem path of a mirrored sprite, for binary serving. */
function spriteFile(no) {
  const n = parseInt(no, 10);
  if (!Number.isFinite(n) || n < 1) return null;
  const file = path.join(SPRITE_DIR, `${n}.png`);
  return fs.existsSync(file) ? file : null;
}

function isWithinScope(nameOrNo) {
  if (!nameOrNo) return false;
  return resolveScope(nameOrNo).in_scope === true;
}

function getMovesFor(nameOrNo) {
  const p = typeof nameOrNo === 'string' ? findPokemon(nameOrNo) : nameOrNo;
  if (!p) return null;
  return getMoves()[p.no] || null;
}

function getStats() {
  const index = getIndex();
  const inScope = index.filter((p) => {
    const n = parseInt(p.no, 10);
    return n >= config.scope.minId && n <= config.scope.maxId;
  }).length;
  const chart = getTypeChart();
  return {
    total_pokemon: inScope,
    mirror_records: index.length,
    scope: `${config.scope.generations} (#${String(config.scope.minId).padStart(3, '0')}-#${config.scope.maxId})`,
    aliases_count: Object.keys(getAliases()).length,
    types_count: Object.keys(chart.chart || {}).length,
    locations_count: Object.keys(getLocations()).filter((k) => !k.startsWith('_')).length,
    out_of_scope_names: getOutOfScope().length,
    moves_records: Object.keys(getMoves()).length,
    pinyin_chars: pinyin.getInfo().dictionary_chars,
    field_coverage: coverageSummary(index),
  };
}

function coverageSummary(index) {
  const fields = ['genus', 'entry', 'entryEn', 'eggGroups', 'catchRate', 'abilityList',
    'genderRatio', 'hatchSteps', 'baseExperience', 'evYield', 'defence', 'signatureMoves'];
  const out = {};
  for (const f of fields) {
    out[f] = index.filter((p) => {
      const v = p[f];
      if (v === undefined || v === null || v === '') return false;
      if (Array.isArray(v)) return v.length > 0;
      return true;
    }).length;
  }
  out.evolution = index.filter((p) => p.evolutionDetail?.from || p.evolutionDetail?.to?.length).length;
  return out;
}

module.exports = {
  getIndex, getAliases, getTypeChart, getLocations, getMoves, getOutOfScope,
  getNameIndex, getSearchTerms,
  findPokemon, findOutOfScope, resolveScope, generationOf,
  fuzzySearch, levenshtein, similar, normalizeQuery,
  getTypeEffectiveness, defenceProfileOf, multiplierBetween, labelFor, typeCn,
  getLocation, getMovesFor, isWithinScope, getStats,
  spriteLocal, spriteUrl, spriteFile,
  // 绿宝石386 扩展数据
  getItems, getSkills, getNatures, getAreas, getSpeciesCn, getStory, getShops, getHeldItems, getPokemonCn,
  getEvolutions, getBreeding, getShopsDetail, getStoryDetail, getGuideImages, findGuideImages, findGroupAlias, findEvolution,
  findItem, findSkill, findNature, findArea, findSpeciesCn,
};
