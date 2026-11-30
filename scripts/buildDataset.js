#!/usr/bin/env node
/**
 * buildDataset.js — rebuild the complete local Pokédex mirror (#001–#493)
 *
 * Source of truth: the official PokeAPI data repository CSV dump
 * (https://github.com/PokeAPI/pokeapi/tree/master/data/v2/csv), mirrored
 * under data/raw/. Everything is derived from that dump, so the whole
 * dataset is reproducible with a single command and needs no API key.
 *
 * Outputs
 *   data/type_chart.json            dense 18×18 matrix (written by buildTypeChart.js)
 *   data/pokemon/index.json         493 enriched records
 *   data/pokemon/aliases.json       alias → official Chinese name
 *   data/pokemon/moves.json         level-up move list per Pokémon
 *   data/pokemon/pinyin.json        hanzi → pinyin (only chars used by the corpus)
 *   data/pokemon/meta.json          build provenance
 *   data/out_of_scope.json          Gen 4+ name table (#387–#1025)
 *   data/sources/missing.csv        fields that could not be sourced
 *
 * Usage: node scripts/buildDataset.js
 */

const fs = require('fs');
const path = require('path');
const { readTable } = require('./lib/csv');
const {
  COLOR, SHAPE, HABITAT, EGG_GROUP, STAT_KEY, GROWTH, EVO_TRIGGER,
  SPECIAL_ROCK, VERSION_GROUP,
} = require('./lib/enums');
const { TYPE_ID, defenceProfile } = require('./lib/typeData');

const TYPE_CN_LOCAL = {
  normal: '一般', fire: '火', water: '水', electric: '电', grass: '草', ice: '冰',
  fighting: '格斗', poison: '毒', ground: '地面', flying: '飞行', psychic: '超能力',
  bug: '虫', rock: '岩石', ghost: '幽灵', dragon: '龙', dark: '恶', steel: '钢', fairy: '妖精',
};
const STAT_CN = { hp: 'HP', atk: '攻击', def: '防御', spAtk: '特攻', spDef: '特防', spe: '速度' };

const ROOT = path.join(__dirname, '..');
const RAW = path.join(ROOT, 'data', 'raw');
const POKE_DIR = path.join(ROOT, 'data', 'pokemon');
const SRC_DIR = path.join(ROOT, 'data', 'sources');

const MIN_ID = 1;
const MAX_ID = 493;
const EXTRA_OUT_OF_SCOPE_MAX = 1025;   // Gen 9 ends at #1025

const LANG = { ja: 1, jaRoma: 2, ko: 3, zhHant: 4, en: 9, zhHans: 12 };

// Level-up move version groups: 漆黑的魅影 is Emerald-based, Gen 4 species
// only exist from Diamond/Pearl onward.
const VG_PRIMARY = 6;     // emerald
const VG_FALLBACKS = [5, 8, 1, 9, 10, 11, 14, 19];   // rs, frlg, rb, dp, pt, hgss, xy, swsh

const warned = [];

// ── Helpers ──────────────────────────────────────────────────
const pad3 = (n) => String(n).padStart(3, '0');
const readRaw = (f) => readTable(path.join(RAW, f));
const writeJson = (p, data) => {
  fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
  const kb = (fs.statSync(p).size / 1024).toFixed(1);
  console.log(`  → ${path.relative(ROOT, p).replace(/\\/g, '/')}  ${kb} KB`);
};
const groupBy = (rows, key) => {
  const m = new Map();
  for (const r of rows) {
    const k = r[key];
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
};

// ── Katakana → Romaji (used when PokeAPI has no trademark romanisation) ──
const KANA = {
  ア: 'a', イ: 'i', ウ: 'u', エ: 'e', オ: 'o', カ: 'ka', キ: 'ki', ク: 'ku', ケ: 'ke', コ: 'ko',
  サ: 'sa', シ: 'shi', ス: 'su', セ: 'se', ソ: 'so', タ: 'ta', チ: 'chi', ツ: 'tsu', テ: 'te', ト: 'to',
  ナ: 'na', ニ: 'ni', ヌ: 'nu', ネ: 'ne', ノ: 'no', ハ: 'ha', ヒ: 'hi', フ: 'fu', ヘ: 'he', ホ: 'ho',
  マ: 'ma', ミ: 'mi', ム: 'mu', メ: 'me', モ: 'mo', ヤ: 'ya', ユ: 'yu', ヨ: 'yo',
  ラ: 'ra', リ: 'ri', ル: 'ru', レ: 're', ロ: 'ro', ワ: 'wa', ヲ: 'o', ン: 'n',
  ガ: 'ga', ギ: 'gi', グ: 'gu', ゲ: 'ge', ゴ: 'go', ザ: 'za', ジ: 'ji', ズ: 'zu', ゼ: 'ze', ゾ: 'zo',
  ダ: 'da', ヂ: 'ji', ヅ: 'zu', デ: 'de', ド: 'do', バ: 'ba', ビ: 'bi', ブ: 'bu', ベ: 'be', ボ: 'bo',
  パ: 'pa', ピ: 'pi', プ: 'pu', ペ: 'pe', ポ: 'po', ヴ: 'vu',
  ァ: 'a', ィ: 'i', ゥ: 'u', ェ: 'e', ォ: 'o', ャ: 'ya', ュ: 'yu', ョ: 'yo', ッ: '',
  'ー': '', '・': '', '♀': 'f', '♂': 'm',
};
function kataToRomaji(s) {
  if (!s) return '';
  let out = '';
  const chars = [...s];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    // small tsu doubles the next consonant
    if (c === 'ッ' && i + 1 < chars.length) {
      const nxt = KANA[chars[i + 1]] || '';
      if (nxt) out += nxt[0];
      continue;
    }
    out += KANA[c] !== undefined ? KANA[c] : /[A-Za-z0-9]/.test(c) ? c : '';
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════════════════════');
  console.log('  Pokédex dataset build  #001–#493  (PokeAPI CSV mirror)');
  console.log('═══════════════════════════════════════════════════════');

  // ── 0. Raw tables ──────────────────────────────────────────
  console.log('\n[0/9] loading raw tables…');
  const tSpecies = readRaw('pokemon_species.csv');
  const tSpeciesNames = readRaw('pokemon_species_names.csv');
  const tFlavor = readRaw('pokemon_species_flavor_text.csv');
  const tPokemon = readRaw('pokemon.csv');
  const tPokeTypes = readRaw('pokemon_types.csv');
  const tPokeAbilities = readRaw('pokemon_abilities.csv');
  const tAbilityNames = readRaw('ability_names.csv');
  const tStats = readRaw('pokemon_stats.csv');
  const tEgg = readRaw('pokemon_egg_groups.csv');
  const tEvolution = readRaw('pokemon_evolution.csv');
  const tItems = readRaw('items.csv');
  const tItemNames = readRaw('item_names.csv');
  const tMoves = readRaw('moves.csv');
  const tMoveNames = readRaw('move_names.csv');
  const tPokeMoves = readRaw('pokemon_moves.csv');

  // ── 1. Name / genus tables ─────────────────────────────────
  console.log('[1/9] indexing names & genera…');
  const NAMES = new Map();   // id → { zhHans, genusZh, zhHant, en, ja, jaRoma, ko, genusEn }
  for (const r of tSpeciesNames) {
    const id = +r.pokemon_species_id;
    const lg = +r.local_language_id;
    if (!NAMES.has(id)) NAMES.set(id, {});
    const e = NAMES.get(id);
    if (lg === LANG.zhHans) { e.zhHans = r.name; e.genusZh = r.genus; }
    else if (lg === LANG.zhHant) { e.zhHant = r.name; e.genusHant = r.genus; }
    else if (lg === LANG.en) { e.en = r.name; e.genusEn = r.genus; }
    else if (lg === LANG.ja) { e.ja = r.name; e.genusJa = r.genus; }
    else if (lg === LANG.jaRoma) { e.jaRoma = r.name; }
    else if (lg === LANG.ko) { e.ko = r.name; }
  }

  // ── 2. Flavor text ─────────────────────────────────────────
  console.log('[2/9] indexing Pokédex flavor text…');
  const FLAVOR = new Map();  // id → { zh: [{ver,text}], en: [{ver,text}] }
  for (const r of tFlavor) {
    const id = +r.species_id;
    const lg = +r.language_id;
    if (lg !== LANG.zhHans && lg !== LANG.en) continue;
    if (!FLAVOR.has(id)) FLAVOR.set(id, { zh: [], en: [] });
    const e = FLAVOR.get(id);
    const text = r.flavor_text.replace(/[\n\r\f\u00ad]/g, '').replace(/\s{2,}/g, ' ').trim();
    if (!text) continue;
    (lg === LANG.zhHans ? e.zh : e.en).push({ ver: +r.version_id, text });
  }
  const pickFlavor = (list) => {
    if (!list || !list.length) return null;
    return [...list].sort((a, b) => b.ver - a.ver)[0].text;
  };

  // The CSV dump only carries flavor text for #1–#100; the REST API cache
  // (scripts/fetchSpecies.js) fills the English text for the remaining ids.
  const SPECIES_API = fs.existsSync(path.join(RAW, 'species_api.json'))
    ? JSON.parse(fs.readFileSync(path.join(RAW, 'species_api.json'), 'utf8'))
    : {};

  // ── 3. Physical / stats / types / abilities ────────────────
  console.log('[3/9] indexing battle data…');
  const POKE = new Map();    // id → {height, weight, exp}
  for (const r of tPokemon) {
    const id = +r.id;
    POKE.set(id, { height: +r.height, weight: +r.weight, exp: +r.base_experience || 0 });
  }

  const TYPES = new Map();   // id → [type, ...] by slot
  for (const r of tPokeTypes) {
    const id = +r.pokemon_id;
    if (!TYPES.has(id)) TYPES.set(id, []);
    TYPES.get(id).push({ slot: +r.slot, type: TYPE_ID[+r.type_id] });
  }
  for (const arr of TYPES.values()) arr.sort((a, b) => a.slot - b.slot);

  const ABILITIES = new Map();
  for (const r of tPokeAbilities) {
    const id = +r.pokemon_id;
    if (!ABILITIES.has(id)) ABILITIES.set(id, []);
    ABILITIES.get(id).push({ ability_id: +r.ability_id, hidden: r.is_hidden === '1', slot: +r.slot });
  }

  const ABILITY_NAME = new Map();
  for (const r of tAbilityNames) {
    const id = +r.ability_id;
    if (!ABILITY_NAME.has(id)) ABILITY_NAME.set(id, {});
    const e = ABILITY_NAME.get(id);
    if (+r.local_language_id === LANG.en) e.en = r.name;
    if (+r.local_language_id === LANG.zhHans) e.zh = r.name;
  }

  const STATS = new Map();
  for (const r of tStats) {
    const id = +r.pokemon_id;
    if (!STATS.has(id)) STATS.set(id, { base: {}, effort: {} });
    const key = STAT_KEY[+r.stat_id];
    if (!key) continue;
    STATS.get(id).base[key] = +r.base_stat;
    STATS.get(id).effort[key] = +r.effort;
  }

  const EGGS = new Map();
  for (const r of tEgg) {
    const id = +r.species_id;
    if (!EGGS.has(id)) EGGS.set(id, []);
    EGGS.get(id).push(+r.egg_group_id);
  }

  const ITEM_NAME = new Map();
  for (const r of tItemNames) {
    if (+r.local_language_id !== LANG.zhHans) continue;
    ITEM_NAME.set(+r.item_id, r.name);
  }
  const ITEM_IDENT = new Map();
  for (const r of tItems) ITEM_IDENT.set(+r.id, r.identifier);

  const MOVE_META = new Map();
  for (const r of tMoves) MOVE_META.set(+r.id, { identifier: r.identifier, power: +r.power || 0 });
  const MOVE_NAME = new Map();
  for (const r of tMoveNames) {
    if (+r.local_language_id !== LANG.zhHans) continue;
    MOVE_NAME.set(+r.move_id, r.name);
  }

  // ── 4. Evolution graph ─────────────────────────────────────
  console.log('[4/9] building evolution graph…');
  const SPECIES = new Map();
  for (const r of tSpecies) SPECIES.set(+r.id, r);

  const evolvesFrom = new Map();   // child → parent
  const children = new Map();      // parent → [child]
  for (const r of tSpecies) {
    const id = +r.id;
    const from = r.evolves_from_species_id ? +r.evolves_from_species_id : null;
    evolvesFrom.set(id, from);
    if (from) {
      if (!children.has(from)) children.set(from, []);
      children.get(from).push(id);
    }
  }

  // condition rows: keep one row per evolved species (lowest version group
  // = the classic/original condition, which matches Gen III-era games).
  const evoRowsByChild = groupBy(tEvolution.filter((r) => r.is_default === '1' || r.is_default === ''), 'evolved_species_id');
  const CONDITION = new Map();
  for (const [childStr, rows] of evoRowsByChild) {
    const best = [...rows].sort((a, b) => (+a.version_group_id || 99) - (+b.version_group_id || 99))[0];
    CONDITION.set(+childStr, best);
  }

  const itemCn = (id) => {
    if (!id) return '';
    const zh = ITEM_NAME.get(+id);
    if (zh) return zh;
    const ident = ITEM_IDENT.get(+id);
    if (ident) return ident.replace(/-/g, ' ');
    return `道具#${id}`;
  };
  const moveCn = (id) => {
    if (!id) return '';
    return MOVE_NAME.get(+id) || MOVE_META.get(+id)?.identifier?.replace(/-/g, ' ') || `招式#${id}`;
  };
  const speciesCn = (id) => NAMES.get(+id)?.zhHans || `#${pad3(+id)}`;

  function evoCondition(row) {
    if (!row) return '';
    const trig = EVO_TRIGGER[+row.evolution_trigger_id]?.cn || '特殊条件';
    const trigEn = EVO_TRIGGER[+row.evolution_trigger_id]?.en || '';
    const p = [];
    const level = +row.minimum_level || 0;
    const happiness = +row.minimum_happiness || 0;
    const beauty = +row.minimum_beauty || 0;
    const affection = +row.minimum_affection || 0;

    if (trigEn === 'use-item') {
      p.push(`使用${itemCn(row.trigger_item_id)}`);
    } else if (trigEn === 'trade') {
      p.push('通信交换');
      if (row.held_item_id) p.push(`携带${itemCn(row.held_item_id)}`);
      if (row.trade_species_id) p.push(`与${speciesCn(row.trade_species_id)}交换`);
    } else if (trigEn === 'level-up' || !trigEn) {
      if (level) p.push(`Lv.${level}`);
      if (happiness) p.push(`亲密度≥${happiness}`);
      if (row.time_of_day === 'day') p.push('白天');
      if (row.time_of_day === 'night') p.push('夜晚');
      if (row.known_move_id) p.push(`学会「${moveCn(row.known_move_id)}」`);
      if (row.known_move_type_id) p.push(`学会${TYPE_CN_LOCAL[TYPE_ID[+row.known_move_type_id]] || TYPE_ID[+row.known_move_type_id]}系招式`);
      if (row.relative_physical_stats === '1') p.push('攻击>防御');
      else if (row.relative_physical_stats === '-1') p.push('攻击<防御');
      else if (row.relative_physical_stats === '0') p.push('攻击=防御');
      if (row.location_id) p.push('特定地点');
      // NOTE: CSV booleans arrive as the strings "0"/"1" — "0" is truthy in JS,
      // so every flag must be compared explicitly.
      if (row.near_special_rock === '1' || row.near_special_rock === '2') {
        p.push(SPECIAL_ROCK[+row.near_special_rock] || '特殊岩石附近');
      }
      if (!p.length) p.push('等级提升');
    } else {
      p.push(trig);
      if (row.trigger_item_id) p.push(`使用${itemCn(row.trigger_item_id)}`);
      if (row.held_item_id) p.push(`携带${itemCn(row.held_item_id)}`);
      if (level) p.push(`Lv.${level}`);
      if (!p.length) p.push('特殊条件');
    }
    if (beauty) p.push(`美丽度≥${beauty}`);
    if (affection) p.push(`友好度≥${affection}`);
    if (row.needs_overworld_rain === '1') p.push('雨天');
    if (row.turn_upside_down === '1') p.push('倒置主机');
    if (+row.gender_id === 1) p.push('雄性');
    else if (+row.gender_id === 2) p.push('雌性');
    return p.join(' + ');
  }

  function familyOf(id) {
    let root = id;
    const seen = new Set();
    while (evolvesFrom.get(root) && !seen.has(root)) {
      seen.add(root);
      root = evolvesFrom.get(root);
    }
    const fam = [];
    const stack = [root];
    while (stack.length) {
      const cur = stack.pop();
      if (fam.includes(cur)) continue;
      fam.push(cur);
      for (const c of (children.get(cur) || [])) stack.push(c);
    }
    return { root, family: fam.sort((a, b) => a - b) };
  }

  function chainText(id, seen = new Set()) {
    const name = speciesCn(id);
    if (seen.has(id)) return name;
    seen.add(id);
    const kids = (children.get(id) || []).filter((k) => NAMES.has(k));
    if (!kids.length) return name;
    const parts = kids.map((k) => {
      const cond = evoCondition(CONDITION.get(k));
      return `${cond ? cond + ' ' : ''}${chainText(k, new Set(seen))}`;
    });
    return `${name} → ${parts.join(' / ')}`;
  }

  // ── 5. Level-up moves ──────────────────────────────────────
  console.log('[5/9] extracting level-up moves…');
  const levelUp = new Map();   // pokemonId → { vg, moves: [{level, move_id}] }
  for (const r of tPokeMoves) {
    if (+r.pokemon_move_method_id !== 1) continue;   // 1 = level-up
    const id = +r.pokemon_id;
    if (id < MIN_ID || id > MAX_ID) continue;
    if (!levelUp.has(id)) levelUp.set(id, new Map());
    const byVg = levelUp.get(id);
    const vg = +r.version_group_id;
    if (!byVg.has(vg)) byVg.set(vg, []);
    byVg.get(vg).push({ level: +r.level || 0, move_id: +r.move_id, order: +r.order || 0 });
  }
  // The CSV dump only covers #1–#128, so the REST API cache tops up the rest.
  const MOVES_API = fs.existsSync(path.join(RAW, 'moves_api.json'))
    ? JSON.parse(fs.readFileSync(path.join(RAW, 'moves_api.json'), 'utf8'))
    : {};
  const VG_NAME_TO_ID = Object.fromEntries(Object.entries(VERSION_GROUP).map(([id, n]) => [n, +id]));

  function pickMoves(id) {
    const byVg = levelUp.get(id);
    if (byVg) {
      let vg = null;
      if (id <= 386 && byVg.has(VG_PRIMARY)) vg = VG_PRIMARY;
      else vg = VG_FALLBACKS.find((v) => byVg.has(v)) || [...byVg.keys()].sort((a, b) => a - b)[0];
      if (vg !== undefined && vg !== null) {
        const moves = byVg.get(vg).sort((a, b) => a.level - b.level || a.order - b.order);
        if (moves.length) return { vg, moves };
      }
    }
    const api = MOVES_API[id];
    if (api && api.moves && api.moves.length) {
      return {
        vg: api.version_group ? VG_NAME_TO_ID[api.version_group] ?? null : null,
        moves: api.moves.map((m) => ({ level: m.level, move_id: m.move_id, order: 0 })),
        source: 'api',
      };
    }
    return { vg: null, moves: [] };
  }

  // ── 6. Pinyin dictionary ───────────────────────────────────
  console.log('[6/9] building pinyin dictionary…');
  const PINYIN_SRC = path.join(RAW, 'pinyin.txt');
  const PINYIN = new Map();   // char → pinyin (tone stripped)
  if (fs.existsSync(PINYIN_SRC)) {
    for (const line of fs.readFileSync(PINYIN_SRC, 'utf8').split('\n')) {
      const m = line.match(/^U\+([0-9A-Fa-f]{4,6}):\s*([^#]+)/);
      if (!m) continue;
      const ch = String.fromCodePoint(parseInt(m[1], 16));
      const py = m[2].trim().split(',')[0].trim()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ü/g, 'v').toLowerCase();
      if (py) PINYIN.set(ch, py);
    }
  } else {
    warned.push('data/raw/pinyin.txt missing → pinyin search disabled');
  }
  const pinyinOf = (zh) => [...(zh || '')]
    .map((c) => PINYIN.get(c) || (/[a-z0-9]/i.test(c) ? c.toLowerCase() : ''))
    .join('');

  // ── 7. Build records ───────────────────────────────────────
  console.log('[7/9] building records…');
  const prevIndex = fs.existsSync(path.join(POKE_DIR, 'index.json'))
    ? JSON.parse(fs.readFileSync(path.join(POKE_DIR, 'index.json'), 'utf8'))
    : [];
  // Only entries explicitly marked (or legacy entries carrying hand-written
  // Chinese text) are preserved across rebuilds.
  const handwritten = new Map();
  for (const p of prevIndex) {
    const isMine = p.entrySource && p.entrySource !== 'handwritten';
    if (!isMine && p.entry && /[\u4e00-\u9fff]/.test(p.entry) && p.entrySource !== 'official_zh' && p.entrySource !== 'generated') {
      handwritten.set(p.no, p);
    } else if (p.entrySource === 'handwritten') {
      handwritten.set(p.no, p);
    }
  }

  const records = [];
  const movesOut = {};

  for (let id = MIN_ID; id <= MAX_ID; id++) {
    const sp = SPECIES.get(id);
    const nm = NAMES.get(id) || {};
    if (!sp || !nm.zhHans) { warned.push(`#${pad3(id)} missing name/species row`); continue; }

    const phys = POKE.get(id) || { height: 0, weight: 0, exp: 0 };
    const typeArr = (TYPES.get(id) || []).map((t) => t.type);
    const st = STATS.get(id) || { base: {}, effort: {} };
    const stats = {
      hp: st.base.hp || 0, atk: st.base.atk || 0, def: st.base.def || 0,
      spAtk: st.base.spAtk || 0, spDef: st.base.spDef || 0, spe: st.base.spe || 0,
    };
    const total = Object.values(stats).reduce((a, b) => a + b, 0);

    const evYield = {};
    for (const [k, v] of Object.entries(st.effort)) if (v) evYield[k] = v;

    const abilityList = (ABILITIES.get(id) || [])
      .sort((a, b) => a.slot - b.slot)
      .map((a) => {
        const names = ABILITY_NAME.get(a.ability_id) || {};
        return {
          name: names.en || `ability-${a.ability_id}`,
          nameCn: names.zh || names.en || `特性#${a.ability_id}`,
          hidden: a.hidden,
        };
      });
    const normalAbilities = abilityList.filter((a) => !a.hidden).map((a) => a.nameCn);
    const hiddenAbility = abilityList.find((a) => a.hidden)?.nameCn || '无';

    const eggGroups = (EGGS.get(id) || []).map((g) => EGG_GROUP[g] || `蛋群#${g}`);

    const colorEntry = COLOR[+sp.color_id] || { en: null, cn: null };
    const shapeEntry = SHAPE[+sp.shape_id] || { en: null, cn: null };
    const habitatEntry = HABITAT[+sp.habitat_id] || null;
    const growthEntry = GROWTH[+sp.growth_rate_id] || { en: null, cn: null };

    const genderRate = +sp.gender_rate;
    const genderRatio = genderRate < 0 ? '无性别'
      : genderRate === 0 ? '全为雄性'
        : genderRate === 8 ? '全为雌性'
          : `雄性${8 - genderRate} : 雌性${genderRate}`;

    const hatchCounter = +sp.hatch_counter || 0;
    const hatchSteps = hatchCounter ? (hatchCounter + 1) * 255 : 0;

    const defence = defenceProfile(typeArr);

    const { root, family } = familyOf(id);
    const parentId = evolvesFrom.get(id);
    const toIds = (children.get(id) || []).filter((k) => NAMES.has(k));
    const evolutionDetail = {
      from: parentId ? { no: pad3(parentId), name: speciesCn(parentId), condition: evoCondition(CONDITION.get(id)) } : null,
      to: toIds.map((k) => ({
        no: pad3(k), name: speciesCn(k), condition: evoCondition(CONDITION.get(k)),
      })),
      family_root: pad3(root),
      family: family.map((f) => pad3(f)),
    };

    const { vg, moves } = pickMoves(id);
    const moveList = moves.map((m) => ({
      level: m.level,
      name: MOVE_NAME.get(m.move_id) || MOVE_META.get(m.move_id)?.identifier?.replace(/-/g, ' ') || `#${m.move_id}`,
      power: MOVE_META.get(m.move_id)?.power || 0,
    }));
    if (moveList.length) {
      const vgName = vg !== null && vg !== undefined
        ? VG_VERSION_NAME(vg)
        : (MOVES_API[id]?.version_group || null);
      movesOut[pad3(id)] = { version_group: vgName, moves: moveList };
    }

    // Signature moves = strongest moves learnable by level-up (fallback: latest learned)
    const byPower = [...moveList].filter((m) => m.power > 0).sort((a, b) => b.power - a.power || a.level - b.level);
    const byLevel = [...moveList].sort((a, b) => b.level - a.level);
    const signatureMoves = [...new Set((byPower.length >= 4 ? byPower : byLevel).map((m) => m.name))].slice(0, 4);

    const rich = handwritten.get(pad3(id));
    const officialZh = pickFlavor(FLAVOR.get(id)?.zh);
    const entryEn = pickFlavor(FLAVOR.get(id)?.en) || SPECIES_API[id]?.flavorEn || null;
    const entryEnAll = (FLAVOR.get(id)?.en || []).map((f) => f.text);
    if (SPECIES_API[id]?.flavorEnAll) {
      for (const t of SPECIES_API[id].flavorEnAll) if (t && !entryEnAll.includes(t)) entryEnAll.push(t);
    }

    let entry, entrySource;
    if (rich && rich.entry) { entry = rich.entry; entrySource = 'handwritten'; }
    else if (officialZh) { entry = officialZh; entrySource = 'official_zh'; }
    else { entry = generateEntry({ nm, colorEntry, shapeEntry, habitatEntry, typeNames: typeArr.map((t) => TYPE_CN_LOCAL[t]), stats, total, isLegendary: sp.is_legendary === '1', isMythical: sp.is_mythical === '1', evolutionDetail, id }); entrySource = 'generated'; }

    const typeNames = typeArr.map((t) => TYPE_CN_LOCAL[t] || t);

    records.push({
      no: pad3(id),
      name: nm.zhHans,
      enName: nm.en || '',
      jpName: nm.ja || '',
      koName: nm.ko || '',
      twName: nm.zhHant || '',
      romaji: (nm.jaRoma || kataToRomaji(nm.ja || '')).replace(/[^A-Za-z]/g, ''),
      aliases: rich?.aliases?.length ? rich.aliases : [],
      genus: nm.genusZh || '',
      genusEn: nm.genusEn || '',
      category: rich?.category || nm.genusZh || nm.genusEn || '',   // kept for the existing UI label
      categoryEn: nm.genusEn || '',
      generation: generationOf(id),
      isLegendary: sp.is_legendary === '1',
      isMythical: sp.is_mythical === '1',
      isBaby: sp.is_baby === '1',
      types: typeArr,
      typeNames,
      color: colorEntry.en,
      colorCn: colorEntry.cn,
      shape: shapeEntry.en,
      shapeCn: shapeEntry.cn,
      habitat: habitatEntry ? habitatEntry.en : null,
      habitatCn: habitatEntry ? habitatEntry.cn : null,
      stats,
      total,
      evYield,
      evTotal: Object.values(evYield).reduce((a, b) => a + b, 0),
      abilities: rich?.abilities || (normalAbilities.join(' / ') || '未知'),
      abilityList,
      hiddenAbility: rich?.hiddenAbility || hiddenAbility,
      height: `${(phys.height / 10).toFixed(1)}m`,
      weight: `${(phys.weight / 10).toFixed(1)}kg`,
      heightM: +(phys.height / 10).toFixed(1),
      weightKg: +(phys.weight / 10).toFixed(1),
      genderRate,
      genderRatio,
      baseHappiness: +sp.base_happiness,
      hatchCounter,
      hatchSteps,
      baseExperience: phys.exp,
      growthRate: growthEntry.en,
      growthRateCn: growthEntry.cn,
      catchRate: +sp.capture_rate,
      eggGroups,
      evolutionChain: [`${chainText(root)}`],
      evolutionDetail,
      defence: {
        immune: defence.immune, quadResist: defence.quadResist, resist: defence.resist,
        weak: defence.weak, quadWeak: defence.quadWeak,
      },
      signatureMoves,
      sprite: `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/other/official-artwork/${id}.png`,
      spriteSmall: `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/${id}.png`,
      entry,
      entrySource,
      entryEn: entryEn || '',
      entryEnAll: entryEnAll.slice(0, 6),
      strategy: rich?.strategy || generateStrategy(nm.zhHans, stats, total, typeNames, defence, abilityList, sp),
    });
  }

  // ── 8. Aliases ─────────────────────────────────────────────
  console.log('[8/9] building alias table…');
  // Only official Simplified-Chinese names are protected from being used as an
  // alias key. English / Japanese / Traditional-Chinese names MUST stay
  // available as aliases — for #101+ they are the only way the traditional
  // (港台) and romanised spellings can be searched at all.
  const realNames = new Set();
  for (const r of records) realNames.add(r.name);

  const aliases = {};
  const addAlias = (key, target, overwrite = false) => {
    if (!key) return;
    const k = String(key).trim();
    if (!k || k.length < 2) return;
    if (realNames.has(k) || realNames.has(k.toLowerCase())) return;
    if (!overwrite && aliases[k] !== undefined) return;
    aliases[k] = target;
  };

  // 8a. previous curated aliases (keeps hand-maintained entries alive)
  const prevAliasPath = path.join(POKE_DIR, 'aliases.json');
  let prevAliasCount = 0;
  if (fs.existsSync(prevAliasPath)) {
    const prev = JSON.parse(fs.readFileSync(prevAliasPath, 'utf8'));
    const valid = new Set(records.map((r) => r.name));
    for (const [k, v] of Object.entries(prev)) {
      if (valid.has(v)) { addAlias(k, v); prevAliasCount++; }
    }
  }

  // 8b. generated name variants
  const pinyinFull = new Map();   // pinyin → [name]
  for (const r of records) {
    const id = +r.no;
    const q = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (r.enName) {
      const base = r.enName;
      addAlias(base, r.name);
      addAlias(base.toLowerCase(), r.name);
      addAlias(q(base), r.name);
      addAlias(base.replace(/\s+/g, '-').toLowerCase(), r.name);
      addAlias(base.replace(/♀/g, '-f').replace(/♂/g, '-m').toLowerCase(), r.name);
    }
    if (r.jpName) addAlias(r.jpName, r.name);
    // r.twName is the record field holding the Traditional-Chinese (港台) name
    if (r.twName && r.twName !== r.name) addAlias(r.twName, r.name);
    if (r.romaji) {
      addAlias(r.romaji, r.name);
      addAlias(r.romaji.toLowerCase(), r.name);
    }
    // pinyin: full spelling always; initials only when unambiguous
    const py = pinyinOf(r.name);
    if (py && py.length >= 3) {
      addAlias(py, r.name);
      if (!pinyinFull.has(py)) pinyinFull.set(py, []);
      pinyinFull.get(py).push(r.name);
    }
    // number forms
    addAlias(`no${id}`.toLowerCase(), r.name);
  }

  // 8c. curated nicknames win over generated variants
  const nickPath = path.join(SRC_DIR, 'nicknames.json');
  let nickCount = 0, nickSkipped = 0;
  // Tracked so 8e can rank curated nicknames ahead of generated variants —
  // the record-level alias array is capped, and without this ordering a
  // curated nickname such as 水狗 → 巨沼怪 was silently truncated away.
  const curatedKeys = new Set();
  if (fs.existsSync(nickPath)) {
    const nick = JSON.parse(fs.readFileSync(nickPath, 'utf8')).nicknames || {};
    const valid = new Set(records.map((r) => r.name));
    for (const [k, v] of Object.entries(nick)) {
      if (!valid.has(v)) { nickSkipped++; continue; }
      if (realNames.has(k)) { nickSkipped++; continue; }
      aliases[k] = v;
      curatedKeys.add(k);
      nickCount++;
    }
  }

  // 8d. initials (only when they map to a single Pokémon) — build after the fact
  const initialCandidates = new Map();
  for (const r of records) {
    const ini = [...r.name].map((c) => (PINYIN.get(c) || '')[0] || '').join('');
    if (ini.length < 3) continue;
    if (!initialCandidates.has(ini)) initialCandidates.set(ini, []);
    initialCandidates.get(ini).push(r.name);
  }
  let iniCount = 0;
  for (const [ini, names] of initialCandidates) {
    if (names.length !== 1) continue;
    if (realNames.has(ini)) continue;
    if (aliases[ini] !== undefined) continue;
    aliases[ini] = names[0];
    iniCount++;
  }

  // 8e. mirror aliases onto each record (capped, for record-level search)
  for (const r of records) {
    const own = Object.entries(aliases)
      .filter(([, v]) => v === r.name)
      .map(([k]) => k)
      // curated nicknames first, then shorter keys (short forms are what
      // humans actually type: 老喷 > Charizard)
      .sort((a, b) => {
        const ca = curatedKeys.has(a) ? 0 : 1;
        const cb = curatedKeys.has(b) ? 0 : 1;
        if (ca !== cb) return ca - cb;
        return a.length - b.length;
      });
    const curated = own.filter((k) => curatedKeys.has(k));
    const rest = [...(r.aliases || []), ...own.filter((k) => !curatedKeys.has(k))];
    r.aliases = [...new Set([...curated, ...rest])].slice(0, 12);
  }

  // ── 9. Out-of-scope table (Gen 4+) ─────────────────────────
  console.log('[9/9] building out-of-scope table…');
  const oosNames = [];
  for (let id = MAX_ID + 1; id <= EXTRA_OUT_OF_SCOPE_MAX; id++) {
    const nm = NAMES.get(id);
    if (!nm || !nm.zhHans) continue;
    oosNames.push({ no: pad3(id), name: nm.zhHans, en: nm.en || '', gen: generationOf(id) });
  }
  oosNames.sort((a, b) => b.name.length - a.name.length);

  // ── Write outputs ──────────────────────────────────────────
  console.log('\nwriting outputs…');
  writeJson(path.join(POKE_DIR, 'index.json'), records);
  writeJson(path.join(POKE_DIR, 'aliases.json'), aliases);
  writeJson(path.join(POKE_DIR, 'moves.json'), movesOut);

  // pinyin dict limited to characters actually needed
  const used = new Set();
  for (const r of records) {
    for (const c of [...r.name, ...r.genus, ...r.typeNames.join(''), ...r.eggGroups.join(''), ...(r.aliases || []).join('')]) used.add(c);
  }
  for (const k of Object.keys(aliases)) for (const c of [...k]) used.add(c);
  const pinyinDict = {};
  for (const c of used) {
    if (/[\u4e00-\u9fff]/.test(c) && PINYIN.has(c)) pinyinDict[c] = PINYIN.get(c);
  }
  writeJson(path.join(POKE_DIR, 'pinyin.json'), {
    _meta: { source: 'mozillazg/pinyin-data (pinyin.txt)', chars: Object.keys(pinyinDict).length, note: '仅收录语料库实际使用的汉字，去声调' },
    dict: pinyinDict,
  });

  writeJson(path.join(ROOT, 'data', 'out_of_scope.json'), {
    _meta: {
      description: '第 4 世代及以后（#387–#1025）的宝可梦名称表，仅用于生成精确的「超出支持范围」提示，不用于作答。',
      count: oosNames.length,
      source: 'PokeAPI pokemon_species_names.csv (zh-Hans)',
    },
    names: oosNames,
  });

  const fieldStats = summarize(records);
  writeJson(path.join(POKE_DIR, 'meta.json'), {
    built_at: new Date().toISOString(),
    source: 'PokeAPI CSV mirror (data/raw)',
    records: records.length,
    aliases: Object.keys(aliases).length,
    pinyin_chars: Object.keys(pinyinDict).length,
    moves_entries: Object.keys(movesOut).length,
    out_of_scope_names: oosNames.length,
    entry_sources: fieldStats.entrySources,
    field_coverage: fieldStats.coverage,
    notes: [
      'entrySource=official_zh 使用 PokeAPI 官方简体中文图鉴文本（Kanto 部分）',
      'entrySource=generated 由本地结构化字段合成中文描述，不含编造内容',
      'entrySource=handwritten 保留项目内人工撰写的条目',
    ],
  });

  if (warned.length) {
    console.warn(`\n⚠ ${warned.length} warnings:`);
    warned.slice(0, 20).forEach((w) => console.warn('  - ' + w));
  }

  // ── Report ─────────────────────────────────────────────────
  console.log('\n═══════════════════════════════════════════════════════');
  console.log(`  records        : ${records.length}`);
  console.log(`  aliases        : ${Object.keys(aliases).length}  (prev ${prevAliasCount} · nicknames ${nickCount} · initials ${iniCount} · skipped ${nickSkipped})`);
  console.log(`  pinyin chars   : ${Object.keys(pinyinDict).length}`);
  console.log(`  moves entries  : ${Object.keys(movesOut).length}`);
  console.log(`  out-of-scope   : ${oosNames.length}`);
  console.log(`  entry sources  : ${JSON.stringify(fieldStats.entrySources)}`);
  console.log('═══════════════════════════════════════════════════════');
}

// ── Local helpers used above ─────────────────────────────────
function VG_VERSION_NAME(vg) {
  return VERSION_GROUP[vg] || `vg-${vg}`;
}

function generationOf(id) {
  if (id <= 151) return 1;
  if (id <= 251) return 2;
  if (id <= 386) return 3;
  if (id <= 493) return 4;
  if (id <= 649) return 5;
  if (id <= 721) return 6;
  if (id <= 809) return 7;
  if (id <= 905) return 8;
  return 9;
}

/**
 * Compose a Chinese Pokédex-style description from structured fields only.
 * Every clause is derived from official data — nothing is invented.
 */
function generateEntry({ nm, colorEntry, shapeEntry, habitatEntry, typeNames, stats, total, isLegendary, isMythical, evolutionDetail, id }) {
  const parts = [];
  const colorCn = colorEntry.cn || '未知色';
  const shapeCn = shapeEntry.cn ? `、${shapeEntry.cn}` : '';
  const genus = nm.genusZh || '未知分类';
  parts.push(`${colorCn}色${shapeCn}的${genus}，${typeNames.join('＋')}属性。`);

  const top = Object.entries(stats).sort((a, b) => b[1] - a[1])[0];
  parts.push(`种族值总和 ${total}，其中${STAT_CN[top[0]]}最为突出（${top[1]}）。`);

  if (habitatEntry) parts.push(`多见于${habitatEntry.cn}一带。`);
  if (isMythical) parts.push('属于幻之宝可梦。');
  else if (isLegendary) parts.push('属于传说的宝可梦。');

  const tos = evolutionDetail?.to || [];
  const from = evolutionDetail?.from;
  if (from && tos.length) parts.push(`由${from.name}进化而来，并可继续进化为${tos.map((t) => t.name).join('、')}。`);
  else if (from) parts.push(`由${from.name}进化而来。`);
  else if (tos.length) parts.push(`可以进化为${tos.map((t) => t.name).join('、')}。`);
  else parts.push('没有进化形态。');

  return parts.join('');
}

function generateStrategy(name, stats, total, typeNames, defence, abilityList, sp) {
  const role = (() => {
    const { atk, spAtk, spe, hp, def, spDef } = stats;
    if (spAtk >= 100 && spe >= 100) return '高速特攻手';
    if (atk >= 100 && spe >= 100) return '高速物攻手';
    if (atk >= 100 && spAtk >= 100) return '双刀型';
    if (hp >= 100 && def >= 100 && spDef >= 100) return '全能坦克';
    if (hp >= 100 && def >= 100) return '物理坦克';
    if (hp >= 100 && spDef >= 100) return '特殊坦克';
    if (spe >= 100) return '速攻手';
    if (atk >= spAtk + 25) return '物攻手';
    if (spAtk >= atk + 25) return '特攻手';
    return '辅助／耐久型';
  })();

  const list = (arr) => (arr.length ? arr.map((t) => TYPE_CN_LOCAL[t] || t).join('、') : '无');
  const abil = abilityList.filter((a) => !a.hidden).map((a) => a.nameCn);

  const bits = [`${role}。种族值总和 ${total}`];
  bits.push(`属性 ${typeNames.join('＋')}`);
  if (stats.spe >= 100) bits.push('速度线偏高，可抢先出手');
  else if (stats.spe <= 50) bits.push('速度偏慢，建议依赖先制或耐久站场');
  bits.push(`弱点：${list(defence.weak.concat(defence.quadWeak))}`);
  const resists = defence.resist.concat(defence.quadResist);
  if (resists.length) bits.push(`抵抗：${list(resists)}`);
  if (defence.immune.length) bits.push(`免疫：${list(defence.immune)}`);
  if (abil.length) bits.push(`可用特性：${abil.join('／')}`);
  if (sp.is_legendary === '1' || sp.is_mythical === '1') bits.push('属于一级神／幻兽，对战规则中通常受限');
  return bits.join('；') + '。';
}

function summarize(records) {
  const entrySources = {};
  const coverage = {};
  const fields = ['genus', 'entry', 'entryEn', 'evolutionDetail', 'eggGroups', 'catchRate', 'abilityList',
    'genderRatio', 'hatchSteps', 'baseExperience', 'evYield', 'defence', 'signatureMoves',
    'habitatCn', 'colorCn', 'shapeCn'];
  for (const f of fields) coverage[f] = 0;
  for (const r of records) {
    entrySources[r.entrySource] = (entrySources[r.entrySource] || 0) + 1;
    for (const f of fields) {
      const v = r[f];
      if (v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)) continue;
      if (f === 'evolutionDetail' && !v.from && (!v.to || v.to.length === 0)) continue;
      coverage[f]++;
    }
  }
  return { entrySources, coverage };
}

main().catch((e) => {
  console.error('\nFATAL:', e.message);
  console.error(e.stack);
  process.exit(1);
});
