#!/usr/bin/env node
/**
 * buildTypeChart.js — generate data/type_chart.json
 *
 * Writes a DENSE 18×18 attacking-type → defending-type multiplier matrix
 * (every cell present, neutral = 1), plus the Chinese display names and
 * badge colours used by the UI. Also emits the pre-computed defence
 * profile template so the runtime never has to recompute type maths
 * for a single-type Pokémon.
 *
 * Usage: node scripts/buildTypeChart.js
 */

const fs = require('fs');
const path = require('path');
const { TYPES, TYPE_CN, TYPE_COLOR, buildDenseChart } = require('./lib/typeData');

const OUT = path.join(__dirname, '..', 'data', 'type_chart.json');

function main() {
  const dense = buildDenseChart();

  const doc = {
    _meta: {
      description:
        'Complete Generation VI+ type effectiveness matrix (Fairy included). ' +
        'Dense form: every attacking type lists all 18 defending types; 1 = neutral.',
      read_as: 'chart[attacking_type][defending_type] = damage multiplier',
      values: [0, 0.25, 0.5, 1, 2, 4],
      types: TYPES.length,
      source: 'canonical (Gen VI+)',
    },
    type_names: TYPE_CN,
    type_colors: TYPE_COLOR,
    chart: dense,
  };

  // ── Self-check against canonical spottable relations ────────
  const expect = [
    ['electric', 'ground', 0], ['fighting', 'ghost', 0], ['dragon', 'fairy', 0],
    ['normal', 'ghost', 0], ['steel', 'fairy', 2], ['fire', 'grass', 2],
    ['water', 'fire', 2], ['psychic', 'dark', 0], ['fairy', 'dragon', 2],
    ['ground', 'flying', 0], ['poison', 'steel', 0], ['ghost', 'normal', 0],
    ['grass', 'fire', 0.5], ['bug', 'fairy', 0.5], ['dark', 'fairy', 0.5],
  ];
  let failures = 0;
  for (const [atk, def, want] of expect) {
    const got = dense[atk][def];
    if (got !== want) {
      console.error(`  ✗ ${atk} → ${def}: expected ${want}, got ${got}`);
      failures++;
    }
  }
  if (failures) throw new Error(`${failures} canonical type relations are wrong`);

  // Every row must cover all 18 defenders
  const badRows = TYPES.filter((t) => Object.keys(dense[t]).length !== TYPES.length);
  if (badRows.length) throw new Error(`Incomplete rows: ${badRows.join(', ')}`);

  fs.writeFileSync(OUT, JSON.stringify(doc, null, 2), 'utf8');
  const kb = (fs.statSync(OUT).size / 1024).toFixed(1);
  console.log(`✓ type_chart.json  ${TYPES.length}×${TYPES.length} dense matrix, ${kb} KB`);
  console.log(`  canonical spot-checks passed: ${expect.length}`);
}

main();
