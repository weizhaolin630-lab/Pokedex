// End-to-end test for the local card matcher (TheFusion21/PokemonCards).
//
// Verifies the acceptance criteria:
//   1. A clean card image matches itself as top-1.
//   2. The result always carries exactly 4 matches (top-1 + 3 runners-up).
//   3. Species linkage resolves for well-known names.
//
// Run after `node scripts/buildCardDataset.js`.
const fs = require('fs');
const path = require('path');
const { matchCard, resolveSpecies, normaliseCardName } = require('../modules/cardMatcher');

const IMG = path.join(__dirname, '..', 'data', 'cards', 'img');

function sampleLibrary(n) {
  const fps = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'cards', 'fingerprints.json'), 'utf8'));
  const entries = fps.entries || [];
  const ids = entries.map((e) => e.id);
  // deterministic-ish sample spread across the library
  const step = Math.max(1, Math.floor(ids.length / n));
  const picked = [];
  for (let i = 0; i < ids.length && picked.length < n; i += step) picked.push(ids[i]);
  return picked;
}

function localFile(id) {
  return path.join(IMG, `${id.replace(/[^\w-]/g, '_')}.png`);
}

async function main() {
  const ids = sampleLibrary(12);
  let selfOk = 0, selfMiss = 0, fourOk = 0;
  const misses = [];

  for (const id of ids) {
    const f = localFile(id);
    if (!fs.existsSync(f)) { console.log(`  ! 缺图 ${id}`); continue; }
    const buf = fs.readFileSync(f);
    const r = matchCard(buf);
    if (r.matches.length === 4) fourOk++; else console.log(`  ! ${id} 返回 ${r.matches.length} 个结果（期望 4）`);
    const top = r.matches[0];
    if (top && top.id === id) selfOk++;
    else { selfMiss++; misses.push(`${id} → ${top?.id || 'none'} (${top?.score})`); }
    process.stdout.write(`\r  ${id} top=${top?.id} score=${top?.score?.toFixed(3)}`);
  }
  console.log('\n');

  console.log('=== 自匹配（干净卡图应命中自身）===');
  console.log(`  命中 ${selfOk}/${ids.length}，未命中 ${selfMiss}`);
  console.log(`  返回恰好 4 个结果：${fourOk}/${ids.length}`);
  if (misses.length) { console.log('  未命中样例：'); misses.slice(0, 8).forEach((m) => console.log('    - ' + m)); }

  console.log('\n=== 名称归一化 + 图鉴映射 ===');
  for (const n of ['Charizard', 'Absol G', 'Dark Ampharos', 'Alolan Exeggutor', 'Pikachu', 'Celebi & Venusaur-GX', 'Blaine\'s Moltres']) {
    const base = normaliseCardName(n);
    const sp = resolveSpecies(n);
    console.log(`  ${n.padEnd(22)} → 归一「${base}」→ ${sp ? `${sp.name} (No.${sp.no}, ${sp.in_scope ? '范围内' : '超范围'})` : '无映射'}`);
  }
}

main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
