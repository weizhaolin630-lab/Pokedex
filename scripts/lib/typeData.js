/**
 * Canonical 18-type effectiveness data (Generation VI onward, Fairy included).
 *
 * Only NON-neutral (≠1x) relations are listed; everything absent is 1x.
 * Read as: ATTACK_CHART[attackingType][defendingType] = damage multiplier.
 *
 * This table is the single source of truth for:
 *   - data/type_chart.json               (dense 18×18 matrix for runtime)
 *   - the defence profile pre-computed for every Pokémon record
 *
 * Values are validated in scripts/testAcceptance.js against canon
 * (e.g. 电→地面 = 0, 格斗→幽灵 = 0, 钢→妖精 = 2, 龙→妖精 = 0).
 */

const TYPES = [
  'normal', 'fire', 'water', 'electric', 'grass', 'ice',
  'fighting', 'poison', 'ground', 'flying', 'psychic', 'bug',
  'rock', 'ghost', 'dragon', 'dark', 'steel', 'fairy',
];

const TYPE_CN = {
  normal: '一般', fire: '火', water: '水', electric: '电', grass: '草', ice: '冰',
  fighting: '格斗', poison: '毒', ground: '地面', flying: '飞行', psychic: '超能力',
  bug: '虫', rock: '岩石', ghost: '幽灵', dragon: '龙', dark: '恶', steel: '钢',
  fairy: '妖精',
};

// Official badge colours (Pokémon type palette).
const TYPE_COLOR = {
  normal: '#A8A878', fire: '#F08030', water: '#6890F0', electric: '#F8D030',
  grass: '#78C850', ice: '#98D8D8', fighting: '#C03028', poison: '#A040A0',
  ground: '#E0C068', flying: '#A890F0', psychic: '#F85888', bug: '#A8B820',
  rock: '#B8A038', ghost: '#705898', dragon: '#7038F8', dark: '#705848',
  steel: '#B8B8D0', fairy: '#EE99AC',
};

// PokeAPI numeric type ids → identifier (used when reading the CSV mirror).
const TYPE_ID = {
  1: 'normal', 2: 'fighting', 3: 'flying', 4: 'poison', 5: 'ground', 6: 'rock',
  7: 'bug', 8: 'ghost', 9: 'steel', 10: 'fire', 11: 'water', 12: 'grass',
  13: 'electric', 14: 'psychic', 15: 'ice', 16: 'dragon', 17: 'dark', 18: 'fairy',
};

const ATTACK_CHART = {
  normal: { rock: 0.5, ghost: 0, steel: 0.5 },
  fire: { fire: 0.5, water: 0.5, grass: 2, ice: 2, bug: 2, rock: 0.5, dragon: 0.5, steel: 2 },
  water: { fire: 2, water: 0.5, grass: 0.5, ground: 2, rock: 2, dragon: 0.5 },
  electric: { water: 2, electric: 0.5, grass: 0.5, ground: 0, flying: 2, dragon: 0.5 },
  grass: {
    fire: 0.5, water: 2, grass: 0.5, poison: 0.5, ground: 2, flying: 0.5,
    bug: 0.5, rock: 2, dragon: 0.5, steel: 0.5,
  },
  ice: {
    fire: 0.5, water: 0.5, grass: 2, ice: 0.5, ground: 2, flying: 2,
    dragon: 2, steel: 0.5,
  },
  fighting: {
    normal: 2, ice: 2, poison: 0.5, flying: 0.5, psychic: 0.5, bug: 0.5,
    rock: 2, ghost: 0, dark: 2, steel: 2, fairy: 0.5,
  },
  poison: { grass: 2, poison: 0.5, ground: 0.5, rock: 0.5, ghost: 0.5, steel: 0, fairy: 2 },
  ground: {
    fire: 2, electric: 2, grass: 0.5, poison: 2, flying: 0, bug: 0.5,
    rock: 2, steel: 2,
  },
  flying: { electric: 0.5, grass: 2, fighting: 2, bug: 2, rock: 0.5, steel: 0.5 },
  psychic: { fighting: 2, poison: 2, psychic: 0.5, dark: 0, steel: 0.5 },
  bug: {
    fire: 0.5, grass: 2, fighting: 0.5, poison: 0.5, flying: 0.5, psychic: 2,
    ghost: 0.5, dark: 2, steel: 0.5, fairy: 0.5,
  },
  rock: { fire: 2, ice: 2, fighting: 0.5, ground: 0.5, flying: 2, bug: 2, steel: 0.5 },
  ghost: { normal: 0, psychic: 2, ghost: 2, dark: 0.5 },
  dragon: { dragon: 2, steel: 0.5, fairy: 0 },
  dark: { fighting: 0.5, psychic: 2, ghost: 2, dark: 0.5, fairy: 0.5 },
  steel: { fire: 0.5, water: 0.5, electric: 0.5, ice: 2, rock: 2, steel: 0.5, fairy: 2 },
  fairy: { fire: 0.5, fighting: 2, poison: 0.5, dragon: 2, dark: 2, steel: 0.5 },
};

/** Expand the sparse table into a dense 18×18 matrix (missing = 1). */
function buildDenseChart() {
  const dense = {};
  for (const atk of TYPES) {
    const row = {};
    for (const def of TYPES) {
      row[def] = ATTACK_CHART[atk][def] !== undefined ? ATTACK_CHART[atk][def] : 1;
    }
    dense[atk] = row;
  }
  return dense;
}

/**
 * Defence profile of a single- or dual-type Pokémon.
 * @param {string[]} defenderTypes one or two type identifiers
 * @returns {{ immune:string[], quadResist:string[], resist:string[],
 *             neutral:string[], weak:string[], quadWeak:string[],
 *             multipliers:Object<string,number> }}
 */
function defenceProfile(defenderTypes) {
  const multipliers = {};
  for (const atk of TYPES) {
    let m = 1;
    for (const def of defenderTypes) {
      m *= ATTACK_CHART[atk][def] !== undefined ? ATTACK_CHART[atk][def] : 1;
    }
    multipliers[atk] = m;
  }
  const bucket = { 0: 'immune', 0.25: 'quadResist', 0.5: 'resist', 1: 'neutral', 2: 'weak', 4: 'quadWeak' };
  const out = { immune: [], quadResist: [], resist: [], neutral: [], weak: [], quadWeak: [], multipliers };
  for (const atk of TYPES) out[bucket[multipliers[atk]]].push(atk);
  return out;
}

/** Effective damage multiplier of an attacking type against defender types. */
function multiplier(atkType, defenderTypes) {
  let m = 1;
  for (const def of defenderTypes) {
    m *= ATTACK_CHART[atkType][def] !== undefined ? ATTACK_CHART[atkType][def] : 1;
  }
  return m;
}

module.exports = {
  TYPES, TYPE_CN, TYPE_COLOR, TYPE_ID, ATTACK_CHART,
  buildDenseChart, defenceProfile, multiplier,
};
