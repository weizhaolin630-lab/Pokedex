/**
 * Enum lookups for the PokeAPI CSV mirror.
 *
 * Some of these tables (colours, evolution triggers, habitats, stat ids)
 * are not published as CSV files in the PokeAPI data repository, so their
 * id → name mappings are declared here explicitly and cross-checked in
 * scripts/testAcceptance.js against known records.
 */

// pokemon_species.color_id → identifier + 中文
const COLOR = {
  1: { en: 'black', cn: '黑' },
  2: { en: 'blue', cn: '蓝' },
  3: { en: 'brown', cn: '棕' },
  4: { en: 'gray', cn: '灰' },
  5: { en: 'green', cn: '绿' },
  6: { en: 'pink', cn: '粉' },
  7: { en: 'purple', cn: '紫' },
  8: { en: 'red', cn: '红' },
  9: { en: 'white', cn: '白' },
  10: { en: 'yellow', cn: '黄' },
};

// pokemon_shapes.id → identifier + 中文（体型，用于描述生成）
const SHAPE = {
  1: { en: 'ball', cn: '球形' },
  2: { en: 'squiggle', cn: '蛇形' },
  3: { en: 'fish', cn: '鱼形' },
  4: { en: 'arms', cn: '双臂形' },
  5: { en: 'blob', cn: '软体形' },
  6: { en: 'upright', cn: '直立形' },
  7: { en: 'legs', cn: '双腿形' },
  8: { en: 'quadruped', cn: '四足形' },
  9: { en: 'wings', cn: '双翼形' },
  10: { en: 'tentacles', cn: '触手形' },
  11: { en: 'heads', cn: '多头形' },
  12: { en: 'humanoid', cn: '人形' },
  13: { en: 'bug-wings', cn: '虫翼形' },
  14: { en: 'armor', cn: '甲壳形' },
};

// pokemon_species.habitat_id → identifier + 中文
const HABITAT = {
  1: { en: 'cave', cn: '洞窟' },
  2: { en: 'forest', cn: '森林' },
  3: { en: 'grassland', cn: '草原' },
  4: { en: 'mountain', cn: '山地' },
  5: { en: 'rough-terrain', cn: '崎岖地带' },
  6: { en: 'sea', cn: '海洋' },
  7: { en: 'urban', cn: '城市' },
  8: { en: 'waters-edge', cn: '水边' },
  9: { en: 'rare', cn: '稀有区域' },
};

// pokemon_egg_groups.egg_group_id → 中文（PokeAPI 官方中文 egg group 名并未发布）
const EGG_GROUP = {
  1: '怪兽群', 2: '水中1群', 3: '虫群', 4: '飞行群', 5: '陆上群',
  6: '妖精群', 7: '植物群', 8: '人型群', 9: '水中3群', 10: '矿物群',
  11: '不定形群', 12: '水中2群', 13: '百变怪群', 14: '龙群', 15: '未发现群',
};

// pokemon_stats.stat_id → record key
const STAT_KEY = { 1: 'hp', 2: 'atk', 3: 'def', 4: 'spAtk', 5: 'spDef', 6: 'spe' };

// growth_rates.id → identifier + 中文
const GROWTH = {
  1: { en: 'slow', cn: '慢速' },
  2: { en: 'medium', cn: '中速' },
  3: { en: 'fast', cn: '快速' },
  4: { en: 'medium-slow', cn: '中慢速' },
  5: { en: 'slow-then-very-fast', cn: '慢后极快（毅力型）' },
  6: { en: 'fast-then-very-slow', cn: '快后极慢（浮夸型）' },
};

// pokemon_evolution.evolution_trigger_id → identifier + 中文
const EVO_TRIGGER = {
  1: { en: 'level-up', cn: '等级提升' },
  2: { en: 'trade', cn: '通信交换' },
  3: { en: 'use-item', cn: '使用道具' },
  4: { en: 'shed', cn: '蜕壳' },
  5: { en: 'spin', cn: '旋转' },
  6: { en: 'tower-of-darkness', cn: '恶之塔' },
  7: { en: 'tower-of-water', cn: '水之塔' },
  8: { en: 'three-critical-hits', cn: '三次要害' },
  9: { en: 'take-damage', cn: '累计受伤' },
  10: { en: 'other', cn: '其他条件' },
};

// nearspecialrock → 中文（pokemon_evolution.near_special_rock 枚举）
const SPECIAL_ROCK = { 1: '苔藓岩附近', 2: '冰之岩附近' };

// evolution condition → 中文（道具）
const ITEM_CN_OVERRIDE = {
  'thunder-stone': '雷之石', 'water-stone': '水之石', 'fire-stone': '火之石',
  'leaf-stone': '叶之石', 'moon-stone': '月之石', 'sun-stone': '太阳之石',
  'dawn-stone': '觉醒之石', 'dusk-stone': '暗之石', 'shiny-stone': '光之石',
  'oval-stone': '浑圆之石', 'ice-stone': '冰之石', 'leaf-stone': '叶之石',
};

// version_group_id → 名称（用于选择招式数据版本）
const VERSION_GROUP = {
  1: 'red-blue', 2: 'yellow', 3: 'gold-silver', 4: 'crystal',
  5: 'ruby-sapphire', 6: 'emerald', 7: 'colosseum', 8: 'xd',
  9: 'diamond-pearl', 10: 'platinum', 11: 'heartgold-soulsilver',
  12: 'black-white', 13: 'black-2-white-2', 14: 'xy',
  15: 'omega-ruby-alpha-sapphire', 16: 'sun-moon', 17: 'ultra-sun-ultra-moon',
  18: 'lets-go-pikachu-lets-go-eevee', 19: 'sword-shield', 20: 'the-isle-of-armor',
  21: 'the-crown-tundra', 22: 'brilliant-diamond-and-shining-pearl',
  23: 'legends-arceus', 24: 'scarlet-violet', 25: 'the-teal-mask',
};

module.exports = {
  COLOR, SHAPE, HABITAT, EGG_GROUP, STAT_KEY, GROWTH, EVO_TRIGGER,
  SPECIAL_ROCK, ITEM_CN_OVERRIDE, VERSION_GROUP,
};
