#!/usr/bin/env node
/**
 * fetchMoves.js — complete the level-up move table from the PokeAPI REST API
 *
 * The CSV dump shipped in the PokeAPI data repository only covers Pokémon
 * #1–#128, so the remaining records are topped up here and cached to
 * data/raw/moves_api.json. results are merged by scripts/buildDataset.js.
 *
 * Resumable: ids already present in the cache are skipped, so the script can
 * be re-run safely after an interruption.
 *
 * Usage:  node scripts/fetchMoves.js [fromId] [toId]
 */

const fs = require('fs');
const path = require('path');

const RAW = path.join(__dirname, '..', 'data', 'raw');
const CACHE = path.join(RAW, 'moves_api.json');
const FROM = +(process.argv[2] || 129);
const TO = +(process.argv[3] || 493);
const CONCURRENCY = 8;
// Emerald first (漆黑的魅影 basis), then Diamond/Pearl for Gen 4 species.
const VG_PRIORITY = ['emerald', 'ruby-sapphire', 'firered-leafgreen', 'diamond-pearl', 'platinum', 'heartgold-soulsilver'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, 'utf8')) : {};
let done = 0;
const todo = [];
for (let id = FROM; id <= TO; id++) if (!cache[id]) todo.push(id);

console.log(`fetchMoves: ${todo.length} ids to fetch (cache has ${Object.keys(cache).length})`);

async function fetchOne(id, attempt = 1) {
  const url = `https://pokeapi.co/api/v2/pokemon/${id}/`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(25000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    // Collect level-up entries per version group
    const byVg = {};
    for (const m of data.moves || []) {
      const moveId = +(m.move.url.match(/\/move\/(\d+)/) || [])[1];
      if (!moveId) continue;
      for (const d of m.version_group_details || []) {
        if (d.move_learn_method?.name !== 'level-up') continue;
        const vg = d.version_group?.name;
        if (!vg) continue;
        if (!byVg[vg]) byVg[vg] = [];
        byVg[vg].push({ level: d.level_learned_at || 0, move_id: moveId });
      }
    }

    const vg = VG_PRIORITY.find((v) => byVg[v] && byVg[v].length) || Object.keys(byVg)[0] || null;
    const entry = vg
      ? { version_group: vg, moves: byVg[vg].sort((a, b) => a.level - b.level) }
      : { version_group: null, moves: [] };
    cache[id] = entry;
  } catch (err) {
    if (attempt < 3) {
      await sleep(600 * attempt);
      return fetchOne(id, attempt + 1);
    }
    cache[id] = { version_group: null, moves: [], error: err.message };
  }
  done++;
  if (done % 10 === 0 || done === todo.length) {
    fs.writeFileSync(CACHE, JSON.stringify(cache), 'utf8');
    process.stdout.write(`\r  fetched ${done}/${todo.length}`);
  }
}

async function main() {
  const queue = todo.slice();
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) {
      const id = queue.shift();
      await fetchOne(id);
    }
  });
  await Promise.all(workers);
  fs.writeFileSync(CACHE, JSON.stringify(cache), 'utf8');
  const ok = Object.values(cache).filter((v) => v.moves && v.moves.length).length;
  console.log(`\n✓ moves_api.json written — ${ok}/${Object.keys(cache).length} entries with level-up moves`);
}

main().catch((e) => {
  fs.writeFileSync(CACHE, JSON.stringify(cache), 'utf8');
  console.error('FATAL', e.message);
  process.exit(1);
});
