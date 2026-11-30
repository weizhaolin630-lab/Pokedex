#!/usr/bin/env node
/**
 * fetchSpecies.js — top up the English Pokédex text from the PokeAPI REST API
 *
 * The CSV dump in the PokeAPI data repository only carries flavor text for
 * species #1–#100, so the rest is fetched here and cached to
 * data/raw/species_api.json (merged by scripts/buildDataset.js).
 *
 * The API holds no Simplified-Chinese text for #101+ (verified), so this only
 * fills the English field, which feeds retrieval vocabulary and prompts.
 *
 * Resumable. Usage: node scripts/fetchSpecies.js [fromId] [toId]
 */

const fs = require('fs');
const path = require('path');

const RAW = path.join(__dirname, '..', 'data', 'raw');
const CACHE = path.join(RAW, 'species_api.json');
const FROM = +(process.argv[2] || 101);
const TO = +(process.argv[3] || 493);
const CONCURRENCY = 8;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, 'utf8')) : {};

const todo = [];
for (let id = FROM; id <= TO; id++) if (!cache[id]) todo.push(id);
console.log(`fetchSpecies: ${todo.length} ids to fetch (cache has ${Object.keys(cache).length})`);

let done = 0;
async function fetchOne(id, attempt = 1) {
  try {
    const res = await fetch(`https://pokeapi.co/api/v2/pokemon-species/${id}/`, {
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const en = (data.flavor_text_entries || []).filter((f) => f.language.name === 'en');
    // newest version wins
    const pick = en.length ? en[en.length - 1] : null;
    cache[id] = {
      flavorEn: pick ? pick.flavor_text.replace(/[\n\r\f\u00ad]/g, '').replace(/\s{2,}/g, ' ').trim() : '',
      flavorEnAll: en.map((f) => f.flavor_text.replace(/[\n\r\f\u00ad]/g, '').replace(/\s{2,}/g, ' ').trim()),
      evolutionChainUrl: data.evolution_chain?.url || null,
    };
  } catch (err) {
    if (attempt < 3) { await sleep(600 * attempt); return fetchOne(id, attempt + 1); }
    cache[id] = { flavorEn: '', flavorEnAll: [], error: err.message };
  }
  done++;
  if (done % 10 === 0 || done === todo.length) {
    fs.writeFileSync(CACHE, JSON.stringify(cache), 'utf8');
    process.stdout.write(`\r  fetched ${done}/${todo.length}`);
  }
}

async function main() {
  const queue = todo.slice();
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) await fetchOne(queue.shift());
  }));
  fs.writeFileSync(CACHE, JSON.stringify(cache), 'utf8');
  const ok = Object.values(cache).filter((v) => v.flavorEn).length;
  console.log(`\n✓ species_api.json written — ${ok}/${Object.keys(cache).length} with English flavor text`);
}

main().catch((e) => {
  fs.writeFileSync(CACHE, JSON.stringify(cache), 'utf8');
  console.error('FATAL', e.message);
  process.exit(1);
});
