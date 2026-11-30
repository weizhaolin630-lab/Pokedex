// 功能验证：在 Node 里模拟浏览器环境，加载 engine.js 并验证核心功能
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', p), 'utf8'));

// 构造 __DATA（与构建脚本一致）
const imageFp = readJson('pokemon/image_fingerprints.json');
const __DATA = {
  index: readJson('pokemon/index.json'),
  aliases: readJson('pokemon/aliases.json'),
  typeChart: readJson('type_chart.json'),
  eliteFour: readJson('eliteFour.json'),
  moveMeta: readJson('pokemon/move_meta.json'),
  moves: readJson('pokemon/moves.json'),
  locations: readJson('locations.json'),
  imageFp: { entries: (imageFp.entries || []).map((e) => ({ no: e.no, name: e.name, enName: e.enName, types: e.types, typeNames: e.typeNames, color: e.color, total: e.total, sprite: e.sprite, fp: e.fp })) },
  outOfScope: readJson('out_of_scope.json'),
  pinyin: readJson('pokemon/pinyin.json'),
  storyDetail: readJson('story_detail.json'),
  items: readJson('items.json'),
  skills: readJson('skills.json'),
  natures: readJson('natures.json'),
  speciesCn: readJson('species_cn.json'),
};

// 模拟浏览器全局
const sandbox = {
  window: { __DATA },
  console,
  fetch: function () { return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}), text: () => Promise.resolve('') }); },
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  Blob: function () {},
  Image: function () {},
  URL: { createObjectURL: () => '', revokeObjectURL: () => {} },
  document: { createElement: () => ({ getContext: () => ({ drawImage: () => {}, getImageData: () => ({ data: new Uint8Array() }) }), width: 0, height: 0 }) },
  location: { href: 'http://localhost/' },
  setTimeout, clearTimeout,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
const engineCode = fs.readFileSync(path.join(ROOT, 'docs', 'engine.js'), 'utf8');
vm.runInContext(engineCode, sandbox, { filename: 'engine.js' });

const E = sandbox.window.__engine;
let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log('  ✅', name); }
  else { fail++; console.log('  ❌', name); }
}

console.log('=== 1. 精确检索 ===');
const pika = E.findPokemon('皮卡丘');
check('findPokemon 皮卡丘 → no=025', pika && pika.no === '025');
check('findPokemon 蒜头王八 → 妙蛙种子', E.findPokemon('蒜头王八')?.name === '妙蛙种子');
check('findPokemon pikaqiu → 皮卡丘', E.findPokemon('pikaqiu')?.name === '皮卡丘');

console.log('=== 2. 模糊检索（描述型）===');
const fuzzy = E.fuzzySearch('蓝色四条腿能喷水的乌龟', 3);
check('模糊检索 top1 是水箭龟', fuzzy[0]?.name === '水箭龟');
check('模糊检索返回≥1条', fuzzy.length >= 1);
const fuzzy2 = E.fuzzySearch('皮卡球', 1);
check('错字 皮卡球 → 皮卡丘', fuzzy2[0]?.name === '皮卡丘');

console.log('=== 3. 属性克制 ===');
const p1 = E.findPokemon('巨沼怪'), p2 = E.findPokemon('火焰鸡');
const eff = E.getTypeEffectiveness(p1, p2);
check('巨沼怪→火焰鸡 4x', eff.forward_multiplier === 4);
check('反向 0.5x', eff.backward_multiplier === 0.5);

console.log('=== 4. 对比 ===');
const cmp = E.buildComparison('巨沼怪', '火焰鸡');
check('对比 ok', cmp.ok === true);
check('对比含 verdict', !!cmp.verdict);
check('对比 markdown 生成', E.comparisonToMarkdown(cmp).includes('VS'));

console.log('=== 5. 对战 ===');
const elite = readJson('eliteFour.json');
const champ = elite.champions[0];
const battle = E.createBattle([{ name: '巨沼怪' }, { name: '烈空坐' }], champ.team.map((m) => ({ no: m.no, level: m.level, moves: m.moves })), 12345);
check('对战创建 ok', battle.ok === true);
const turn = E.stepTurn(battle, null);
check('回合执行', !!turn && turn.events.length > 0);
const snap = E.snapshotBattle(battle);
check('快照含双方', !!snap.player_active && !!snap.enemy_active);

console.log('=== 6. 问答分类路由 ===');
const r1 = E.classifyAndRoute('巨沼怪在哪里抓');
check('location 路由', r1.route === 'location' && r1.retrieved_data.primary.name === '巨沼怪');
const r2 = E.classifyAndRoute('火焰鸡 vs 蜥蜴王谁强');
check('compare 路由', r2.route === 'compare');
const r3 = E.classifyAndRoute('波加曼在哪里抓');
check('gen4 超范围', r3.route === 'generation_exceeded');
const r4 = E.classifyAndRoute('今天天气怎么样');
check('闲聊→澄清', ['clarification', 'identify'].includes(r4.route));

console.log('=== 7. 完整回答（模板）===');
const ans = E.answerChat('皮卡丘');
check('回答含皮卡丘', ans.markdown.includes('皮卡丘'));
check('visual_data 含 pokemon', !!ans.visual_data.pokemon);
const ans2 = E.answerChat('巨沼怪在哪里抓');
check('攻略回答含捕捉攻略', ans2.markdown.includes('捕捉攻略') || ans2.visual_data.location);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
