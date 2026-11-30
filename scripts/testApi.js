#!/usr/bin/env node
/**
 * API smoke test — exercises every HTTP endpoint of the local engine.
 *
 * Usage:
 *   node scripts/testApi.js                 # starts nothing, expects :3456 up
 *   node scripts/testApi.js --spawn         # boots server.js itself
 *
 * Zero dependencies: uses built-in fetch and bypasses any proxy by talking
 * to 127.0.0.1 directly.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

// Use a private, unlikely-to-collide port by default. If the harness silently
// attached to an already-running server on 3456 it would validate stale code
// instead of the working tree — which is exactly the mistake this guards against.
const PORT = process.env.TEST_PORT || process.env.PORT || String(3400 + Math.floor(Math.random() * 200));
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.join(__dirname, '..');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function get(p) {
  const r = await fetch(`${BASE}${p}`);
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

async function post(p, payload) {
  const r = await fetch(`${BASE}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

async function waitForServer(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function run() {
  console.log('\n── 1. Health & metadata ───────────────────────');
  const health = await get('/api/health');
  check('GET /api/health', health.status === 200 && health.body.status === 'ok');
  check('health reports offline image tier', health.body?.image?.offline_enabled === true);
  check('health reports 493-record fingerprint library', health.body?.image?.library === 493,
    `got ${health.body?.image?.library}`);

  const scope = await get('/api/scope');
  check('GET /api/scope', scope.body?.success === true);
  check('scope is #001-#386', scope.body?.min_id === 1 && scope.body?.max_id === 386);
  check('scope counts in-range answers only', scope.body?.total_pokemon === 386,
    `got ${scope.body?.total_pokemon}`);
  check('scope exposes the 493-record mirror', scope.body?.mirror_records === 493);
  check('field coverage is complete for required fields',
    ['genus', 'entry', 'eggGroups', 'catchRate', 'abilityList', 'defence', 'signatureMoves']
      .every((f) => scope.body?.field_coverage?.[f] === 493),
    JSON.stringify(scope.body?.field_coverage));

  const types = await get('/api/types');
  check('GET /api/types', types.body?.success === true && types.body?.types?.length === 18,
    `types=${types.body?.types?.length}`);
  check('type chart is 18×18 dense',
    Object.keys(types.body?.chart || {}).length === 18 &&
    Object.keys(types.body.chart.water || {}).length === 18);
  check('type labels are Chinese',
    types.body?.types?.find((t) => t.en === 'water')?.cn === '水');

  console.log('\n── 2. Pokémon detail ──────────────────────────');
  const byName = await get('/api/pokemon/' + encodeURIComponent('喷火龙'));
  check('GET /api/pokemon/喷火龙', byName.status === 200 && byName.body?.pokemon?.name === '喷火龙');
  check('detail includes local sprite', /^\/sprites\/6\.png$/.test(byName.body?.pokemon?.sprite || ''),
    byName.body?.pokemon?.sprite);
  check('detail includes defence profile', byName.body?.defence_profile?.quadWeak?.includes('rock'));
  check('detail includes moves', (byName.body?.move_count || 0) > 0,
    `move_count=${byName.body?.move_count}`);
  check('moves carry level + power',
    (byName.body?.moves?.list || []).every((m) => typeof m.level === 'number' && typeof m.name === 'string'));
  check('detail includes egg groups', (byName.body?.pokemon?.eggGroups || []).length > 0);
  check('detail includes evolution chain', (byName.body?.pokemon?.evolutionChain || []).length > 0);
  check('in-scope record has no scope note', byName.body?.in_scope === true && !byName.body?.scope_note);

  const byNo = await get('/api/pokemon/25');
  check('GET /api/pokemon/25 resolves by number', byNo.body?.pokemon?.name === '皮卡丘');
  const byAlias = await get('/api/pokemon/' + encodeURIComponent('蒜头王八'));
  check('GET /api/pokemon/蒜头王八 resolves by nickname', byAlias.body?.pokemon?.name === '妙蛙种子');
  const byTw = await get('/api/pokemon/' + encodeURIComponent('妙蛙種子'));
  check('GET /api/pokemon/妙蛙種子 resolves by traditional name', byTw.body?.pokemon?.name === '妙蛙种子');
  const byPinyin = await get('/api/pokemon/pikaqiu');
  check('GET /api/pokemon/pikaqiu resolves by pinyin', byPinyin.body?.pokemon?.name === '皮卡丘');

  const gen4 = await get('/api/pokemon/445');
  check('Gen 4 record is flagged out of scope', gen4.body?.in_scope === false);
  check('Gen 4 record carries a scope note', /超出本系统支持范围/.test(gen4.body?.scope_note || ''),
    gen4.body?.scope_note);
  check('Gen 4 lookup still returns the mirror record', gen4.body?.pokemon?.name === '烈咬陆鲨',
    gen4.body?.pokemon?.name);

  const missing = await get('/api/pokemon/' + encodeURIComponent('这不是宝可梦'));
  check('unknown id → 404', missing.status === 404 && missing.body?.error === 'not_found');

  console.log('\n── 3. Candidate search ────────────────────────');
  const s1 = await get('/api/search?q=' + encodeURIComponent('电老鼠'));
  check('search 电老鼠 finds 皮卡丘 first', s1.body?.results?.[0]?.name === '皮卡丘',
    JSON.stringify(s1.body?.results?.map((r) => r.name)));
  const s2 = await get('/api/search?q=' + encodeURIComponent('格斗鸡'));
  check('search 格斗鸡 finds 火焰鸡 first', s2.body?.results?.[0]?.name === '火焰鸡');
  const s3 = await get('/api/search?q=' + encodeURIComponent('bulbasaor'));
  check('search tolerates the typo bulbasaor', s3.body?.results?.[0]?.name === '妙蛙种子');
  const s4 = await get('/api/search?q=' + encodeURIComponent('会喷火的橙色蜥蜴'));
  check('search handles a descriptive query',
    ['喷火龙', '小火龙', '火恐龙'].includes(s4.body?.results?.[0]?.name),
    s4.body?.results?.[0]?.name);
  const s5 = await get('/api/search?q=' + encodeURIComponent('不存在xyz'));
  check('search does not recall a Pokémon for nonsense',
    !s5.body?.results?.length || s5.body.results[0].score < 0.6,
    JSON.stringify(s5.body?.results?.slice(0, 2)));
  const s6 = await get('/api/search?q=&limit=5');
  check('empty search is a clean no-op', s6.body?.count === 0 && Array.isArray(s6.body?.results));

  console.log('\n── 4. Comparison ──────────────────────────────');
  const c1 = await post('/api/compare', { a: '巨沼怪', b: '火焰鸡' });
  check('POST /api/compare', c1.status === 200 && c1.body?.success === true);
  check('compare returns 6 stat rows', c1.body?.comparison?.stats?.length === 6);
  check('compare computes forward 4x (water→fire/ground)', c1.body?.comparison?.effectiveness?.forward_multiplier === 4);
  check('compare computes backward 0.5x', c1.body?.comparison?.effectiveness?.backward_multiplier === 0.5);
  check('compare picks the correct winner', c1.body?.comparison?.advantages?.attack_edge === 'a');
  check('compare marks the 4x grass weakness',
    (c1.body?.comparison?.notes || []).some((n) => /4 倍弱点/ .test(n) && /草/.test(n)),
    JSON.stringify(c1.body?.comparison?.notes));
  check('compare renders markdown',
    /巨沼怪 VS 火焰鸡/.test(c1.body?.markdown || '') && /\| 能力 \|/.test(c1.body?.markdown || ''));

  const c2 = await get('/api/compare?a=' + encodeURIComponent('蒜头王八') + '&b=' + encodeURIComponent('老喷'));
  check('GET /api/compare resolves both nicknames', c2.body?.success === true &&
    c2.body?.comparison?.a?.name === '妙蛙种子' && c2.body?.comparison?.b?.name === '喷火龙');
  check('type effectiveness is mutual 0.25x/4x (grass↔fire/flying)',
    c2.body?.comparison?.effectiveness?.forward_multiplier === 0.25 &&
    c2.body?.comparison?.effectiveness?.backward_multiplier === 4,
    `${c2.body?.comparison?.effectiveness?.forward_multiplier} / ${c2.body?.comparison?.effectiveness?.backward_multiplier}`);

  const c3 = await post('/api/compare', { a: '皮卡丘', b: '皮卡丘' });
  check('same Pokémon is rejected', c3.body?.success === false && c3.body?.comparison?.same === true);
  check('same-Pokémon markdown explains why', /两只不同的宝可梦/.test(c3.body?.markdown || ''));

  const c4 = await post('/api/compare', { a: '皮卡丘', b: '不存在xyz' });
  check('unresolvable side is rejected', c4.body?.success === false);
  check('rejection names the missing side',
    (c4.body?.comparison?.missing || []).includes('不存在xyz'),
    JSON.stringify(c4.body?.comparison?.missing));

  const c5 = await post('/api/compare', { a: '超梦', b: '烈空坐' });
  check('legendary comparison works', c5.body?.success === true && c5.body?.comparison?.totals?.a === 680);

  console.log('\n── 5. Image recognition (offline tier) ────────');
  const spritePath = path.join(ROOT, 'data', 'raw', 'sprites', '25.png');
  let img = { status: 0, body: null };
  if (fs.existsSync(spritePath)) {
    const b64 = fs.readFileSync(spritePath).toString('base64');
    img = await post('/api/image-search', { image: b64, mimeType: 'image/png' });
    check('POST /api/image-search', img.status === 200 && img.body?.success === true);
    check('offline tier is used when vision is off', img.body?.metadata?.tier === 'offline_perceiver',
      img.body?.metadata?.tier);
    check('sprite identifies as 皮卡丘', img.body?.visual_data?.pokemon?.name === '皮卡丘');
    check('match is confident', img.body?.visual_data?.image_match?.confident === true);
    check('candidates carry confidence scores',
      (img.body?.visual_data?.candidates || []).every((c) => typeof c.confidence === 'number'));
  } else {
    check('sprite fixture present', false, spritePath);
  }
  const badImg = await post('/api/image-search', { image: 'bm90LWFuLWltYWdl', mimeType: 'image/jpeg' });
  check('garbage payload fails gracefully', badImg.status === 200 && badImg.body?.success === false);
  check('failure explains the tiers tried',
    /已尝试的识别通道/.test(badImg.body?.markdown || ''));

  console.log('\n── 6. Sprite mirror ───────────────────────────');
  const sp = await fetch(`${BASE}/sprites/25.png`);
  const buf = Buffer.from(await sp.arrayBuffer());
  check('GET /sprites/25.png', sp.status === 200 && sp.headers.get('content-type') === 'image/png');
  check('served bytes look like a PNG', buf[0] === 0x89 && buf[1] === 0x50);
  const sp404 = await fetch(`${BASE}/sprites/9999.png`);
  check('missing sprite → 404', sp404.status === 404);

  console.log('\n── 7. Chat workflow (degraded LLM path) ───────');
  const chat = await post('/api/chat', { message: '巨沼怪 vs 火焰鸡' });
  check('POST /api/chat returns a payload', chat.status === 200 && chat.body?.success === true);
  check('chat detects the compare route', chat.body?.metadata?.route === 'compare',
    chat.body?.metadata?.route);
  check('chat ships comparison data to the UI',
    chat.body?.visual_data?.comparison?.ok === true);
  check('chat markdown contains the shared verdict',
    (chat.body?.markdown || '').includes(chat.body?.visual_data?.comparison?.headline || '@@'),
    chat.body?.visual_data?.comparison?.headline);
  check('chat preserves the order the user asked for (A first)',
    chat.body?.visual_data?.comparison?.a?.name === '巨沼怪' &&
    chat.body?.visual_data?.comparison?.b?.name === '火焰鸡',
    `${chat.body?.visual_data?.comparison?.a?.name} vs ${chat.body?.visual_data?.comparison?.b?.name}`);
  const chatRev = await post('/api/chat', { message: '火焰鸡 vs 巨沼怪' });
  check('reversed phrasing reverses the pair',
    chatRev.body?.visual_data?.comparison?.a?.name === '火焰鸡' &&
    chatRev.body?.visual_data?.comparison?.b?.name === '巨沼怪',
    `${chatRev.body?.visual_data?.comparison?.a?.name} vs ${chatRev.body?.visual_data?.comparison?.b?.name}`);
  const chatNick = await post('/api/chat', { message: '蒜头王八 对比 老喷' });
  check('compare works with two nicknames',
    chatNick.body?.visual_data?.comparison?.a?.name === '妙蛙种子' &&
    chatNick.body?.visual_data?.comparison?.b?.name === '喷火龙',
    `${chatNick.body?.visual_data?.comparison?.a?.name} vs ${chatNick.body?.visual_data?.comparison?.b?.name}`);
  const chat2 = await post('/api/chat', { message: '烈咬陆鲨强吗' });
  check('chat blocks a Gen 4 Pokémon',
    chat2.body?.metadata?.route === 'generation_exceeded',
    chat2.body?.metadata?.route);
  const chat3 = await post('/api/chat', { message: '怎么做红烧肉' });
  check('chat keeps small talk out of scope',
    ['out_of_scope', 'generation_exceeded', 'clarification'].includes(chat3.body?.metadata?.route),
    chat3.body?.metadata?.route);
  const chat4 = await post('/api/chat', { message: '' });
  check('empty chat message → 400', chat4.status === 400);

  console.log('\n── 8. 需求清单验收（八项功能） ─────────────────');
  const req = [];

  // 1. 数据库扩充
  req.push(['1 数据库扩充', scope.body?.mirror_records === 493 &&
    (types.body?.types?.length === 18) &&
    (await get('/sprites/493.png').then((r) => r.status === 200)),
    `mirror=${scope.body?.mirror_records}, sprites#493 ok`]);

  // 2. 向量检索 RAG
  const stats = await get('/api/stats');
  const vr = stats.body?.vector_rag || {};
  req.push(['2 向量检索 RAG',
    vr.type === 'hybrid' && vr.channels?.includes('bm25') && vr.documents === 493 &&
    (vr.embedding?.dim || 0) > 0,
    `type=${vr.type}, dim=${vr.embedding?.dim}`]);
  const ragCase = await get('/api/search?q=' + encodeURIComponent('会放电的黄色老鼠'));
  req.push(['2 语义召回可用', ragCase.body?.results?.[0]?.name === '皮卡丘',
    ragCase.body?.results?.[0]?.name]);

  // 3. 多模态图片处理（离线通道）
  req.push(['3 多模态图片处理', img?.body?.metadata?.tier === 'offline_perceiver' ||
    img?.body?.metadata?.tier === 'vision_llm',
    `tier=${img?.body?.metadata?.tier}`]);

  // 4. 对比功能动态化 — 三组任意搭配，全部走同一逻辑
  const pairs = [['皮卡丘', '卡比兽'], ['暴飞龙', '班基拉斯'], ['急冻鸟', '巨金怪']];
  let cmpOk = 0;
  for (const [x, y] of pairs) {
    const r = await post('/api/compare', { a: x, b: y });
    if (r.body?.success && r.body?.comparison?.stats?.length === 6) cmpOk++;
  }
  req.push(['4 对比功能动态化', cmpOk === pairs.length, `${cmpOk}/${pairs.length} 组任意搭配成功`]);

  // 5. 别名 / 昵称映射
  const nickChecks = [['蒜头王八', '妙蛙种子'], ['格斗鸡', '火焰鸡'], ['水狗', '巨沼怪'], ['天空龙', '烈空坐']];
  let nickOk = 0;
  for (const [nick, target] of nickChecks) {
    const r = await get('/api/pokemon/' + encodeURIComponent(nick));
    if (r.body?.pokemon?.name === target) nickOk++;
  }
  req.push(['5 别名昵称映射', nickOk === nickChecks.length && (scope.body?.aliases_count || 0) > 4000,
    `${nickOk}/${nickChecks.length} 俗称命中, aliases=${scope.body?.aliases_count}`]);

  // 6. 属性克制表
  const waterFire = await post('/api/compare', { a: '水箭龟', b: '喷火龙' });
  const ef = waterFire.body?.comparison?.effectiveness;
  req.push(['6 属性克制表',
    ef?.forward_multiplier === 2 && ef?.backward_multiplier === 0.5 &&
    waterFire.body?.comparison?.defence?.b?.quadWeak?.includes('rock'),
    `水→火 ${ef?.forward_multiplier}x / 火→水 ${ef?.backward_multiplier}x`]);

  // 7. 完整字段补全
  const fc = scope.body?.field_coverage || {};
  const REQUIRED = ['genus', 'entry', 'eggGroups', 'catchRate', 'abilityList',
    'genderRatio', 'hatchSteps', 'baseExperience', 'evYield', 'defence', 'signatureMoves'];
  const fullFields = REQUIRED.filter((f) => fc[f] === 493);
  req.push(['7 完整字段补全', fullFields.length === REQUIRED.length,
    `${fullFields.length}/${REQUIRED.length} 字段 493/493`]);

  // 8. 模糊搜索增强
  const fuzzyCases = [
    ['皮卡球', '皮卡丘', '错字容错'],
    ['bulbasaor', '妙蛙种子', '英文错拼'],
    ['妙蛙種子', '妙蛙种子', '繁体'],
    ['pikaqiu', '皮卡丘', '拼音全拼'],
    ['电老鼠', '皮卡丘', '俗称'],
  ];
  let fuzzyOk = 0;
  const fuzzyDetail = [];
  for (const [q, target, label] of fuzzyCases) {
    const r = await get('/api/search?q=' + encodeURIComponent(q));
    const hit = r.body?.results?.[0]?.name;
    if (hit === target) fuzzyOk++;
    else fuzzyDetail.push(`${label}:${q}→${hit}`);
  }
  req.push(['8 模糊搜索增强', fuzzyOk === fuzzyCases.length,
    `${fuzzyOk}/${fuzzyCases.length}${fuzzyDetail.length ? ' | ' + fuzzyDetail.join(',') : ''}`]);

  for (const [name, ok, detail] of req) check(name, ok, ok ? '' : detail);
  console.log('');
  console.log('  需求清单：' + req.filter(([, ok]) => ok).length + '/' + req.length + ' 项通过');

  console.log('\n═══════════════════════════════════════════════');
  console.log(`  ${passed} passed, ${failed} failed`);
  console.log('═══════════════════════════════════════════════\n');
  if (failures.length) {
    console.log('Failures:');
    failures.forEach((f) => console.log(`  · ${f}`));
    console.log('');
  }
  return failed === 0;
}

(async () => {
  const spawnServer = process.argv.includes('--spawn');
  let child = null;
  let childExited = null;

  if (spawnServer) {
    child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(PORT),
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
        // Point the two remote models at a dead local port so the tests
        // exercise the deterministic fallback paths in well under a second
        // instead of waiting out the real timeouts.
        JEV_ENDPOINT: 'http://127.0.0.1:9/v1/systemone',
        LLM_BASE_URL: 'http://127.0.0.1:9',
        JEV_TIMEOUT_MS: '1500',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', () => {});
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d;
      process.stderr.write(`[server] ${d}`);
    });
    child.on('exit', (code) => { childExited = { code, stderr }; });
  }

  const up = await waitForServer();
  if (!up) {
    console.error(`\nServer did not come up on ${BASE}.`);
    if (childExited) {
      console.error(`Spawned server exited with code ${childExited.code}.`);
      if (/EADDRINUSE/.test(childExited.stderr)) {
        console.error(`Port ${PORT} is already in use — set TEST_PORT to a free port.`);
      }
    } else if (!spawnServer) {
      console.error('Start it with "node server.js" first, or pass --spawn.');
    }
    if (child) child.kill();
    process.exit(1);
  }

  console.log(`\nTarget: ${BASE}${spawnServer ? ' (freshly spawned)' : ' (pre-existing server)'}`);

  let ok = false;
  try {
    ok = await run();
  } catch (err) {
    console.error('Test harness error:', err);
  } finally {
    if (child) child.kill();
  }
  process.exit(ok ? 0 : 1);
})();
