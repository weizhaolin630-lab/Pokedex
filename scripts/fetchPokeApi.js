#!/usr/bin/env node
/**
 * fetchPokeApi.js — Database Expansion Script
 *
 * Fetches #001-#493 Pokémon data from two sources:
 *   1. Purukitto dataset (GitHub) — names (CN/JP/EN), stats, types, abilities,
 *      egg groups, evolution, height, weight, description, images
 *   2. PokeAPI species endpoint — catch_rate, color
 *
 * Merges with existing 12-Pokémon index.json to preserve rich Chinese
 * entries, strategies, signature moves, and aliases.
 *
 * Output:
 *   - data/pokemon/index.json (expanded to 493 entries)
 *   - data/pokemon/aliases.json (expanded with generated aliases)
 *
 * Usage: node scripts/fetchPokeApi.js
 */

const fs = require('fs');
const path = require('path');

// ─── Configuration ──────────────────────────────────────────
const MIN_ID = 1;
const MAX_ID = 493;
const BATCH_SIZE = 25;
const PURUKITTO_URL =
  'https://raw.githubusercontent.com/Purukitto/pokemon-data.json/master/pokedex.json';
const POKEAPI_SPECIES = (id) => `https://pokeapi.co/api/v2/pokemon-species/${id}/`;
const SPRITE_URL = (id) =>
  `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/other/official-artwork/${id}.png`;

// ─── Chinese Type Mapping (Purukitto capitalized → CN) ──────
const TYPE_CN = {
  Normal: '一般', Fire: '火', Water: '水', Electric: '电', Grass: '草',
  Ice: '冰', Fighting: '格斗', Poison: '毒', Ground: '地面', Flying: '飞行',
  Psychic: '超能力', Bug: '虫', Rock: '岩石', Ghost: '幽灵', Dragon: '龙',
  Dark: '恶', Steel: '钢', Fairy: '妖精',
};

// ─── Chinese Egg Group Mapping (Purukitto names → CN) ───────
const EGG_CN = {
  Monster: '怪兽群', 'Water 1': '水中1群', 'Water 2': '水中2群',
  'Water 3': '水中3群', Bug: '虫群', Flying: '飞行群',
  Field: '陆上群', Ground: '陆上群',   // Purukitto uses "Field"
  Fairy: '妖精群', Grass: '植物群', Plant: '植物群',  // Purukitto uses "Grass"
  'Human-Like': '人型群', Humanshape: '人型群',  // Purukitto uses "Human-Like"
  Mineral: '矿物群',
  Amorphous: '不定形群', Indeterminate: '不定形群',  // Purukitto uses "Amorphous"
  Ditto: '百变怪群', Dragon: '龙群',
  Undiscovered: '未发现群', 'No Eggs': '未发现群', Genderless: '未发现群',
};

// ─── Evolution Trigger Translations ──────────────────────────
function translateTrigger(trigger) {
  if (!trigger) return '';
  const t = trigger.trim();

  // Level X
  let m;
  if ((m = t.match(/^Level\s+(\d+)$/i))) return `Lv.${m[1]}`;

  // Use X (stone/item) → 使用X
  if ((m = t.match(/^use\s+(.+)$/i))) {
    const item = m[1];
    const itemMap = {
      'Water Stone': '水之石', 'Thunder Stone': '雷之石',
      'Fire Stone': '火之石', 'Leaf Stone': '叶之石',
      'Moon Stone': '月之石', 'Sun Stone': '太阳之石',
      'Dawn Stone': '觉醒之石', 'Dusk Stone': '暗之石',
      'Shiny Stone': '光之石', 'Oval Stone': '浑圆之石',
      'Thunderstone': '雷之石', 'Waterstone': '水之石',
      'Firestone': '火之石', 'Leafstone': '叶之石',
      'Moonstone': '月之石', 'Sunstone': '太阳之石',
    };
    return `使用${itemMap[item] || item}`;
  }

  // High Friendship with time condition
  if (/high\s+friendship/i.test(t)) {
    if (/day/i.test(t)) return '白天亲密度';
    if (/night/i.test(t)) return '夜晚亲密度';
    return '亲密度';
  }

  // Level up near specific rock
  if (/level\s+up\s+near/i.test(t)) {
    if (/mossy/i.test(t)) return '苔藓岩附近进化';
    if (/icy/i.test(t)) return '冰岩附近进化';
    return '特定地点进化';
  }

  // High Affection + move
  if (/high\s+affection/i.test(t)) return '高亲密度+特定招式';

  // Trade
  if (/trade/i.test(t)) {
    if (/holding/i.test(t)) return '携带道具通信交换';
    return '通信交换';
  }

  // Level up knowing move
  if (/knowing\s+move/i.test(t)) return '学会特定招式后进化';

  // Level up holding item
  if (/holding\s+(item|.*stone)/i.test(t)) return '携带特定道具进化';

  // Direct match
  const direct = {
    'Water Stone': '水之石', 'Thunder Stone': '雷之石',
    'Fire Stone': '火之石', 'Leaf Stone': '叶之石',
    'Moon Stone': '月之石', 'Sun Stone': '太阳之石',
    'Trade': '通信交换', 'High Friendship': '亲密度',
    'Use Item': '使用道具', 'Dawn Stone': '觉醒之石',
    'Dusk Stone': '暗之石', 'Shiny Stone': '光之石',
    'Oval Stone': '浑圆之石',
  };
  return direct[t] || t;
}

// ─── Derive color from primary type ──────────────────────────
function deriveColor(types) {
  const colorMap = {
    fire: 'red', water: 'blue', grass: 'green', electric: 'yellow',
    psychic: 'purple', ice: 'white', dragon: 'purple', dark: 'black',
    ghost: 'purple', rock: 'brown', ground: 'brown', steel: 'gray',
    poison: 'purple', bug: 'green', flying: 'gray', fighting: 'brown',
    normal: 'gray', fairy: 'pink',
  };
  return colorMap[types[0]] || 'gray';
}

// ─── Generate basic strategy from stats ──────────────────────
function generateStrategy(stats, types) {
  const total =
    stats.hp + stats.atk + stats.def + stats.spAtk + stats.spDef + stats.spe;
  const isHighAtk = stats.atk > 100;
  const isHighSpAtk = stats.spAtk > 100;
  const isHighSpe = stats.spe > 100;
  const isHighHP = stats.hp > 100;
  const isHighDef = stats.def > 100;
  const isHighSpDef = stats.spDef > 100;

  let role;
  if (isHighSpAtk && isHighSpe) role = '高速特攻手';
  else if (isHighAtk && isHighSpe) role = '高速物攻手';
  else if (isHighHP && isHighDef && isHighSpDef) role = '全能坦克';
  else if (isHighHP && isHighDef) role = '物理坦克';
  else if (isHighHP && isHighSpDef) role = '特殊坦克';
  else if (isHighAtk && isHighHP) role = '物理输出坦克';
  else if (isHighSpAtk && isHighHP) role = '特殊输出坦克';
  else if (isHighSpe) role = '速攻手';
  else if (isHighAtk) role = '物攻手';
  else if (isHighSpAtk) role = '特攻手';
  else role = '辅助型';

  return `${role}。种族值总和${total}。`;
}

// ─── Build evolution chains from Purukitto data ───────────────
function buildEvolutionChains(puruMap) {
  const nextMap = {};       // id → [{ nextId, trigger }]
  const allNextIds = new Set();

  for (const id in puruMap) {
    const puru = puruMap[id];
    if (puru.evolution && puru.evolution.next && puru.evolution.next.length > 0) {
      // Filter out next entries referencing IDs beyond our scope (Gen 6+)
      nextMap[id] = puru.evolution.next
        .filter(([nextId]) => parseInt(nextId) <= MAX_ID)
        .map(([nextId, trigger]) => ({
          nextId: parseInt(nextId),
          trigger,
        }));
      if (nextMap[id].length === 0) delete nextMap[id];
      else {
        for (const { nextId } of nextMap[id]) {
          allNextIds.add(nextId);
        }
      }
    }
  }

  // Roots: IDs not referenced as anyone's "next"
  const roots = [];
  for (const id in puruMap) {
    if (!allNextIds.has(parseInt(id))) {
      roots.push(parseInt(id));
    }
  }

  const chains = {};

  function buildChain(id, visited, isRoot) {
    if (visited.includes(id)) return { members: [], text: '' };

    const name = puruMap[id]?.name?.chinese || `#${id}`;
    const members = [id];
    let text = name;

    const nexts = nextMap[id];
    if (nexts && nexts.length > 0) {
      if (nexts.length === 1) {
        // Linear evolution
        const { nextId, trigger } = nexts[0];
        const triggerCn = translateTrigger(trigger);
        const sub = buildChain(nextId, [...visited, id], false);
        text += ` ${triggerCn} → ${sub.text}`;
        members.push(...sub.members);
      } else {
        // Branching evolution (e.g., Eevee)
        const branchTexts = nexts.map(({ nextId, trigger }) => {
          const triggerCn = translateTrigger(trigger);
          const sub = buildChain(nextId, [...visited, id], false);
          members.push(...sub.members);
          return `${sub.text}(${triggerCn})`;
        });
        text += ' → ' + branchTexts.join(' / ');
      }
    } else if (isRoot) {
      // Root with no evolution — truly standalone
      text = `${name} (无进化)`;
    }
    // If not root and no next, just return the name (end of chain)

    return { members, text };
  }

  // Build from roots
  for (const rootId of roots) {
    const chain = buildChain(rootId, [], true);
    for (const member of chain.members) {
      chains[member] = [chain.text];
    }
  }

  // Fill in standalone Pokémon (no evolution, not part of any chain)
  for (const id in puruMap) {
    const numId = parseInt(id);
    if (!chains[numId]) {
      const name = puruMap[id].name.chinese;
      if (!nextMap[id] && !allNextIds.has(numId)) {
        chains[numId] = [`${name} (无进化)`];
      } else if (allNextIds.has(numId) && !chains[numId]) {
        // Should have been assigned by a root's chain, but just in case
        chains[numId] = [`${name} (进化链成员)`];
      }
    }
  }

  return chains;
}

// ─── Batched fetch from PokeAPI species endpoint ─────────────
async function fetchPokeApiSpecies(ids) {
  const results = {};
  const batchSize = BATCH_SIZE;

  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize);
    const promises = batch.map(async (id) => {
      try {
        const response = await fetch(POKEAPI_SPECIES(id), {
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        return {
          id,
          capture_rate: data.capture_rate,
          color: data.color?.name,
        };
      } catch (err) {
        console.warn(`  PokeAPI species #${id} failed: ${err.message}`);
        return { id, capture_rate: null, color: null };
      }
    });

    const batchResults = await Promise.all(promises);
    for (const r of batchResults) {
      results[r.id] = r;
    }

    const done = Math.min(i + batchSize, ids.length);
    process.stdout.write(
      `\r  PokeAPI species: ${done}/${ids.length} (${Math.round((done / ids.length) * 100)}%)`
    );
  }
  console.log('');
  return results;
}

// ─── Main ────────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════════════');
  console.log('  Pokemon Database Expansion: #001-#493');
  console.log('═══════════════════════════════════════════════\n');

  // ── Step 1: Download Purukitto dataset ────────────────────
  console.log('[1/5] Downloading Purukitto dataset...');
  const puruResponse = await fetch(PURUKITTO_URL);
  if (!puruResponse.ok) {
    throw new Error(`Failed to download Purukitto dataset: HTTP ${puruResponse.status}`);
  }
  const puruRaw = await puruResponse.json();

  // Build map: id → entry (only 1-493)
  const puruMap = {};
  for (const entry of puruRaw) {
    if (entry.id >= MIN_ID && entry.id <= MAX_ID) {
      puruMap[entry.id] = entry;
    }
  }
  console.log(`  Downloaded ${Object.keys(puruMap).length} entries (IDs ${MIN_ID}-${MAX_ID})`);

  // ── Step 2: Build evolution chains ────────────────────────
  console.log('\n[2/5] Building evolution chains...');
  const evolutionChains = buildEvolutionChains(puruMap);
  const chainCount = Object.keys(evolutionChains).length;
  console.log(`  Built ${chainCount} evolution chain entries`);

  // ── Step 3: Fetch catch_rate + color from PokeAPI ─────────
  console.log('\n[3/5] Fetching catch_rate & color from PokeAPI...');
  const ids = [];
  for (let id = MIN_ID; id <= MAX_ID; id++) {
    ids.push(id);
  }
  const pokeApiData = await fetchPokeApiSpecies(ids);
  const successCount = Object.values(pokeApiData).filter(
    (d) => d.capture_rate !== null
  ).length;
  console.log(`  PokeAPI: ${successCount}/${ids.length} successful`);

  // ── Step 4: Load existing rich data for 12 Pokémon ────────
  console.log('\n[4/5] Loading existing rich data...');
  const existingIndexPath = path.join(__dirname, '..', 'data', 'pokemon', 'index.json');
  const existingAliasesPath = path.join(__dirname, '..', 'data', 'pokemon', 'aliases.json');

  const existingIndex = JSON.parse(fs.readFileSync(existingIndexPath, 'utf-8'));
  const existingAliases = JSON.parse(fs.readFileSync(existingAliasesPath, 'utf-8'));

  // Map existing entries by no (zero-padded)
  const existingMap = {};
  for (const p of existingIndex) {
    existingMap[p.no] = p;
  }
  console.log(`  Loaded ${Object.keys(existingMap).length} existing rich entries`);

  // ── Step 5: Merge & generate output ───────────────────────
  console.log('\n[5/5] Merging data & writing output...');
  const newIndex = [];
  const newAliases = {};
  const allPokemonNames = new Set();

  // First pass: collect all Chinese names (for alias cleanup)
  for (const id in puruMap) {
    allPokemonNames.add(puruMap[id].name.chinese);
  }

  // Generate index entries
  for (let id = MIN_ID; id <= MAX_ID; id++) {
    const puru = puruMap[id];
    if (!puru) {
      console.warn(`  Missing Purukitto entry for #${id}, skipping`);
      continue;
    }

    const no = String(id).padStart(3, '0');
    const apiData = pokeApiData[id] || {};

    // Types
    const types = (puru.type || []).map((t) => t.toLowerCase());
    const typeNames = (puru.type || []).map((t) => TYPE_CN[t] || t);

    // Stats
    const base = puru.base || {};
    const stats = {
      hp: base.HP || 0,
      atk: base.Attack || 0,
      def: base.Defense || 0,
      spAtk: base['Sp. Attack'] || 0,
      spDef: base['Sp. Defense'] || 0,
      spe: base.Speed || 0,
    };
    const total = stats.hp + stats.atk + stats.def + stats.spAtk + stats.spDef + stats.spe;

    // Abilities
    const abilityList = (puru.profile?.ability || []).map((a) => ({
      name: a[0],
      isHidden: a[1] === 'true',
    }));
    const abilities = abilityList
      .filter((a) => !a.isHidden)
      .map((a) => a.name)
      .join(', ') || '未知';
    const hiddenAbility =
      abilityList.find((a) => a.isHidden)?.name || '无';

    // Egg groups
    const eggGroups = (puru.profile?.egg || []).map(
      (e) => EGG_CN[e] || e
    );

    // Height/weight (normalize format: "0.7 m" → "0.7m")
    const height = (puru.profile?.height || '').replace(/\s+/g, '');
    const weight = (puru.profile?.weight || '').replace(/\s+/g, '');

    // Color (from PokeAPI or derived from type)
    const color = apiData.color || deriveColor(types);

    // Catch rate (from PokeAPI)
    const catchRate = apiData.capture_rate ?? 0;

    // Evolution chain
    const evolutionChain =
      evolutionChains[id] || [`${puru.name.chinese} (无进化)`];

    // Check if we have existing rich data (original 12 with Chinese entries)
    const existing = existingMap[no];
    // Only treat as "rich" if the entry text contains Chinese characters
    // (the original 12 have hand-written Chinese entries; generated ones have English)
    const isRich = existing && /[\u4e00-\u9fff]/.test(existing.entry || '');

    const entry = {
      no,
      name: puru.name.chinese,
      enName: puru.name.english || '',
      jpName: puru.name.japanese || '',
      aliases: isRich ? (existing.aliases || []) : [],
      category: isRich ? (existing.category || '') : (puru.species || ''),
      types,
      typeNames,
      color,
      stats,
      total,
      abilities: isRich ? (existing.abilities || abilities) : abilities,
      hiddenAbility: isRich ? (existing.hiddenAbility || hiddenAbility) : hiddenAbility,
      height,
      weight,
      eggGroups,
      evolutionChain: isRich ? (existing.evolutionChain || evolutionChain) : evolutionChain,
      catchRate,
      signatureMoves: isRich ? (existing.signatureMoves || []) : [],
      sprite: SPRITE_URL(id),
      entry: isRich ? (existing.entry || '') : (puru.description || ''),
      strategy: isRich ? (existing.strategy || generateStrategy(stats, types)) : generateStrategy(stats, types),
    };

    newIndex.push(entry);
    allPokemonNames.add(puru.name.chinese);

    // Generate aliases: English name → Chinese name
    if (puru.name.english && puru.name.english !== puru.name.chinese) {
      newAliases[puru.name.english] = puru.name.chinese;
    }
    // Japanese name → Chinese name
    if (puru.name.japanese && puru.name.japanese !== puru.name.chinese) {
      newAliases[puru.name.japanese] = puru.name.chinese;
    }
  }

  // Merge existing aliases, but REMOVE any alias whose key is now an actual
  // Pokémon name in the expanded index (those should match directly)
  for (const [alias, standard] of Object.entries(existingAliases)) {
    if (allPokemonNames.has(alias)) {
      // This alias key is now an actual Pokémon name — skip it
      continue;
    }
    // Only keep if the standard name still exists in the new index
    if (allPokemonNames.has(standard)) {
      newAliases[alias] = standard;
    }
  }

  // Write output files
  const outputPath = path.join(__dirname, '..', 'data', 'pokemon');
  fs.writeFileSync(
    path.join(outputPath, 'index.json'),
    JSON.stringify(newIndex, null, 2),
    'utf-8'
  );
  fs.writeFileSync(
    path.join(outputPath, 'aliases.json'),
    JSON.stringify(newAliases, null, 2),
    'utf-8'
  );

  // Stats
  const fileSize = fs.statSync(path.join(outputPath, 'index.json')).size;
  const fileSizeKB = (fileSize / 1024).toFixed(1);

  console.log(`\n═══════════════════════════════════════════════`);
  console.log(`  Done!`);
  console.log(`  Pokemon entries: ${newIndex.length}`);
  console.log(`  Aliases: ${Object.keys(newAliases).length}`);
  console.log(`  index.json: ${fileSizeKB} KB`);
  console.log(`  aliases.json: ${(JSON.stringify(newAliases).length / 1024).toFixed(1)} KB`);
  console.log(`  Existing rich data preserved: ${Object.keys(existingMap).length} entries`);
  console.log(`  PokeAPI species success: ${successCount}/${ids.length}`);
  console.log(`═══════════════════════════════════════════════\n`);

  // Print sample entries
  console.log('Sample entries:');
  for (const id of [1, 25, 150, 384, 493]) {
    const p = newIndex.find((e) => e.no === String(id).padStart(3, '0'));
    if (p) {
      console.log(`  #${p.no} ${p.name} (${p.enName}) | ${p.typeNames.join('/')} | 总和${p.total} | ${p.evolutionChain[0]?.substring(0, 50)}`);
    }
  }
}

// ─── Run ─────────────────────────────────────────────────────
main().catch((err) => {
  console.error('\nFATAL ERROR:', err.message);
  console.error(err.stack);
  process.exit(1);
});
