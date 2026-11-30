/**
 * Acceptance test runner — hits the local workflow API and checks the
 * 6 acceptance criteria from the requirement doc (Pokemon Prompt.docx).
 *
 * Run: node scripts/testAcceptance.js
 * Note: bypass the local proxy when calling localhost
 *       NO_PROXY=localhost,127.0.0.1 node scripts/testAcceptance.js
 */

const CASES = [
  { id: '1', name: '模糊描述识别', q: '蓝色、四条腿、能喷水的乌龟', expect: '水箭龟', key: 'pokemon' },
  { id: '1b', name: '精确名称识别', q: '裂空座', expect: '烈空坐', key: 'pokemon' },
  { id: '3', name: '两只宝可梦对比', q: '蜥蜴王 vs 火焰鸡', expect: 'compare', key: 'route' },
  { id: '4', name: '捕捉攻略', q: '巨沼怪在哪里抓', expect: 'location', key: 'route' },
  { id: '5', name: '别名模糊搜索', q: '格斗鸡在哪抓？', expect: '火焰鸡', key: 'pokemon' },
  { id: '6a', name: 'Gen4 超范围(镜像内有记录)', q: '波加曼在哪里抓', expect: 'generation_exceeded', key: 'route' },
  { id: '6b', name: 'Gen5 超范围(镜像内无记录)', q: '藤藤蛇在哪里抓', expect: 'generation_exceeded', key: 'route' },
  { id: '7', name: '超范围/闲聊兜底', q: '今天天气怎么样', expect: 'out_of_scope', key: 'route' },
];

const ENDPOINT = process.env.ENDPOINT || 'http://localhost:3456/api/chat';

async function callApi(message) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  const t0 = Date.now();
  try {
    const r = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
      signal: controller.signal,
    });
    return { ok: true, data: await r.json(), ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: e.message, ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

function headline(md, n = 110) {
  const line = String(md || '')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#'))
    .find((l) => l.includes('结论') || l.includes('抱歉') || l.trim());
  return String(line || '').replace(/[*>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
}

(async () => {
  const rows = [];
  for (const c of CASES) {
    const res = await callApi(c.q);
    if (!res.ok) { rows.push({ ...c, status: 'REQUEST_ERROR', got: res.error, ms: res.ms, pass: false }); continue; }

    const d = res.data;
    const meta = d.metadata || {};
    const vd = d.visual_data || {};
    const got = c.key === 'route' ? meta.route : (vd.pokemon ? vd.pokemon.name : '-');
    const pass = got === c.expect;

    rows.push({
      ...c, got, pass,
      jev: meta.jev_classification
        ? `${meta.jev_classification.request_type}(${meta.jev_classification.request_type_confidence})`
        : (meta.jev_error ? `ERR:${meta.jev_error.reason}` : 'n/a'),
      source: meta.source,
      llm_error: meta.llm_error ? meta.llm_error.reason : '-',
      jev_tokens: `${(meta.jev_usage || {}).input_tokens || 0}/${(meta.jev_usage || {}).output_tokens || 0}`,
      llm_tokens: `${(meta.llm_usage || {}).input_tokens || 0}/${(meta.llm_usage || {}).output_tokens || 0}`,
      ms: res.ms,
      headline: headline(d.markdown),
    });
  }

  console.log('\n===================== ACCEPTANCE TEST =====================\n');
  for (const r of rows) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`[${mark}] #${r.id} ${r.name}`);
    console.log(`       查询: "${r.q}"  期望: ${r.expect}  实际: ${r.got}`);
    console.log(`       route=${r.route || r.got} | jev=${r.jev} | source=${r.source} | llm_err=${r.llm_error}`);
    console.log(`       tokens: jev=${r.jev_tokens} llm=${r.llm_tokens} | ${r.ms}ms`);
    console.log(`       输出: ${r.headline}`);
    console.log('');
  }
  const passed = rows.filter((r) => r.pass).length;
  console.log(`===================== ${passed}/${rows.length} PASSED =====================\n`);
})();
