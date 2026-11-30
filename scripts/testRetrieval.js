#!/usr/bin/env node
/**
 * testRetrieval.js — retrieval quality harness
 *
 * Runs a set of "describe it without naming it" queries — plus a small-talk
 * control group — through the lexical channel, the dense embedding channel
 * and the fused hybrid, and reports top-1 / top-3 hit rates.
 *
 * The control group matters as much as the positives: a retriever that
 * confidently answers "今天天气怎么样" with 固拉多 is unusable. The harness
 * therefore also reports how often the top dense score of a NON-Pokémon
 * query exceeds the top dense score of a real descriptive query, which is
 * why classification stays a JEV responsibility.
 *
 * Usage: node scripts/testRetrieval.js
 */

const path = require('path');
const rag = require('../modules/vectorRag');
const embeddings = require('../modules/embeddings');
const dataset = require('../modules/localDataset');

// ── Query set ────────────────────────────────────────────────
// `expect` lists acceptable answers (any position counts as a hit).
// `expect` = every defensibly-correct answer (broad, to measure retrieval
// rather than the author's taste). `strict` = the answers the requirement
// document itself names, tracked separately.
const CASES = [
  { q: '蓝色、四条腿、能喷水的乌龟', expect: ['水箭龟', '杰尼龟', '卡咪龟', '沼跃鱼', '巨沼怪', '乌波', '沼王', '土台龟'], strict: ['水箭龟'] },
  { q: '能喷火的蜥蜴', expect: ['喷火龙', '小火龙', '火恐龙', '蜥蜴王', '森林蜥蜴', '木守宫', '小火焰猴', '烈焰猴'], strict: ['喷火龙'] },
  { q: '会放电的老鼠', expect: ['皮卡丘', '雷丘', '皮丘', '正电拍拍', '负电拍拍', '电飞鼠'], strict: ['皮卡丘'] },
  { q: '绿色的龙', expect: ['烈空坐', '蜥蜴王', '快龙', '沙漠蜻蜓', '哈克龙', '迷你龙', '刺龙王', '热带龙', '暴飞龙', '七夕青鸟'], strict: ['烈空坐'] },
  { q: '背上长着大树／花的乌龟', expect: ['妙蛙花', '妙蛙种子', '妙蛙草', '龟草'], strict: ['妙蛙花'] },
  { q: '会飞的虫子', expect: ['大针蜂', '巴大蝶', '飞天螳螂', '摩鲁蛾', '蜻蜻蜓', '狩猎凤蝶', '毒粉蛾', '铁面忍者', '雨翅蛾'], strict: [] },
  { q: '海里的神兽', expect: ['盖欧卡', '洛奇亚', '水君', '玛纳霏'], strict: ['盖欧卡'] },
  { q: '很凶的鲤鱼', expect: ['暴鲤龙', '鲤鱼王', '铁炮鱼', '巨牙鲨'], strict: ['暴鲤龙'] },
  { q: '火山里的红鸟', expect: ['火焰鸟', '凤王', '火暴兽', '炎帝', '火岩鼠'], strict: ['火焰鸟'] },
  { q: '会喷火的猴子', expect: ['火暴猴', '火焰鸡', '小火焰猴', '烈焰猴', '猛火猴', '猴怪', '火恐龙'], strict: [] },
  { q: '背上长着种子的青蛙', expect: ['妙蛙种子', '妙蛙草', '妙蛙花', '蚊香蝌蚪', '蚊香君', '蚊香泳士', '土居忍士'], strict: ['妙蛙种子'] },
  { q: '头上长着尖角的水系神兽', expect: ['盖欧卡', '水君', '洛奇亚', '刺龙王'], strict: [] },
  { q: '和猫一样的宝可梦', expect: ['喵喵', '猫老大', '向尾喵', '优雅猫', '太阳伊布', '月亮伊布', '雷公', '狃拉'], strict: [] },
  { q: '会飞的龙', expect: ['快龙', '烈空坐', '暴飞龙', '沙漠蜻蜓', '哈克龙', '迷你龙', '刺龙王', '七夕青鸟', '热带龙'], strict: [] },
  { q: '紫色的小蝙蝠', expect: ['超音蝠', '大嘴蝠', '叉字蝠', '波波', '烈雀'], strict: ['超音蝠'] },
  { q: '长着腿的石头人', expect: ['隆隆岩', '大岩蛇', '小拳石', '隆隆石', '朝北鼻', '雷吉洛克', '大钢蛇'], strict: [] },
  { q: '像海星的宝可梦', expect: ['海星星', '宝石海星', '太阳珊瑚', '樱花鱼'], strict: ['海星星'] },
  { q: '沙子里藏着的鳄鱼', expect: ['地震鲶', '沙河马', '小锯鳄', '蓝鳄', '大力鳄', '土居忍士', '穿山鼠', '沙基拉斯'], strict: [] },
  { q: '会喷火的鸡', expect: ['火焰鸡', '火稚鸡', '力壮鸡', '火岩鼠'], strict: ['火焰鸡'] },
  { q: '特别懒的宝可梦', expect: ['请假王', '懒人獭', '过动猿', '卡比兽', '大舌头'], strict: ['请假王'] },
  { q: '水系御三家', expect: ['水箭龟', '大力鳄', '巨沼怪', '杰尼龟', '水跃鱼', '小锯鳄', '卡咪龟', '沼跃鱼'], strict: [] },
  { q: '幽灵', expect: ['耿鬼', '鬼斯', '鬼斯通', '梦妖', '梦妖魔', '勾魂眼', '夜巡灵', '诅咒娃娃'], strict: [] },
];

const CONTROLS = [
  '今天天气怎么样',
  '你好',
  '帮我写一首诗',
  '1+1等于几',
  '北京在哪个省',
  '明天要下雨吗',
  '推荐一部电影',
  '怎么做红烧肉',
];

function rankOf(list, expected) {
  for (let i = 0; i < list.length; i++) {
    if (expected.includes(list[i])) return i;
  }
  return -1;
}

function evaluate(name, fn, allCases = CASES) {
  let t1 = 0, t3 = 0, t5 = 0;
  const misses = [];
  let sumMs = 0;

  for (const c of allCases) {
    const t0 = Date.now();
    const res = fn(c.q);
    sumMs += Date.now() - t0;
    const names = res.map((r) => r.name);
    const rank = rankOf(names, c.expect);
    if (rank === 0) t1++;
    if (rank >= 0 && rank < 3) t3++;
    if (rank >= 0 && rank < 5) t5++;
    if (rank !== 0) misses.push(`${c.q}→${names.slice(0, 3).join('/')}`);
  }

  const n = allCases.length;
  console.log(
    `${name.padEnd(11)}${((t1 / n) * 100).toFixed(1).padStart(6)}%  ` +
    `${((t3 / n) * 100).toFixed(1).padStart(6)}%  ` +
    `${((t5 / n) * 100).toFixed(1).padStart(6)}%  ` +
    `${(sumMs / n).toFixed(1).padStart(7)}ms`
  );
  return misses;
}

/** How often the requirement document's own target answer is in the top 5. */
function strictScore(fn) {
  const strictCases = CASES.filter((c) => c.strict && c.strict.length);
  let hit1 = 0, hit5 = 0;
  const miss = [];
  for (const c of strictCases) {
    const names = fn(c.q).map((r) => r.name);
    const rank = rankOf(names, c.strict);
    if (rank === 0) hit1++;
    if (rank >= 0 && rank < 5) hit5++;
    else miss.push(`${c.q}→${names.slice(0, 3).join('/')}`);
  }
  return { n: strictCases.length, hit1, hit5, miss };
}

function main() {
  console.log('── 检索质量（描述型查询，n=' + CASES.length + '）──');
  console.log(`${'channel'.padEnd(11)}${'top1'.padEnd(8)}${'top3'.padEnd(8)}${'top5'.padEnd(8)}${'avg'.padEnd(10)}`);
  console.log('─'.repeat(52));

  const denseOnly = (q) => embeddings.search(q, 5).map((r) => r.pokemon);
  const hybrid = (q) => rag.search(q, 5);
  const fuzzy = (q) => dataset.fuzzySearch(q, 5);

  const mDense = evaluate('dense', denseOnly);
  const mHybrid = evaluate('hybrid', hybrid);
  const mFuzzy = evaluate('fuzzy', fuzzy);

  console.log('\n── top-1 misses ──');
  for (const [label, list] of [['dense', mDense], ['hybrid', mHybrid], ['fuzzy', mFuzzy]]) {
    console.log(`${label.padEnd(8)} ${list.length === 0 ? 'none' : list.slice(0, 8).join(' | ')}`);
  }

  console.log('\n── 需求文档指定的目标答案命中率（strict）──');
  for (const [label, fn] of [['dense', denseOnly], ['hybrid', hybrid], ['fuzzy', fuzzy]]) {
    const s = strictScore(fn);
    console.log(
      `${label.padEnd(8)} top1 ${s.hit1}/${s.n}  top5 ${s.hit5}/${s.n}` +
      (s.miss.length ? `   未命中: ${s.miss.join(' | ')}` : '')
    );
  }

  console.log('\n── 对照：非宝可梦查询的最高相似度（应低于正常描述型查询）──');
  const leg = CASES.map((c) => Math.max(...embeddings.search(c.q, 1).map((r) => r.score), 0));
  const legAvg = leg.reduce((a, b) => a + b, 0) / leg.length;
  console.log(`  描述型查询  平均最高分 ${legAvg.toFixed(3)}   区间 ${Math.min(...leg).toFixed(3)}–${Math.max(...leg).toFixed(3)}`);
  for (const c of CONTROLS) {
    const top = embeddings.search(c, 1)[0];
    console.log(`  ${c.padEnd(12)} 最高分 ${top ? top.score.toFixed(3) : '0.000'}  (${top ? top.pokemon.name : '-'})`);
  }

  console.log('\n── 索引信息 ──');
  console.log(JSON.stringify(rag.getInfo(), null, 1));
}

main();
