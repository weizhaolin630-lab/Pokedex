#!/usr/bin/env node
/**
 * Front-end integration test.
 *
 * There is no headless browser available in this environment, so instead of
 * skipping UI verification entirely this harness:
 *   1. extracts the real inline <script> from public/index.html
 *   2. builds a minimal DOM shim from the ids that actually exist in the markup
 *   3. executes the page script inside a vm context with a live fetch
 *   4. drives the compare flow (setMode → selectSlot ×2 → runCompare)
 *   5. asserts against what the script actually rendered
 *
 * That catches null-dereference and rendering bugs in the compare panel and
 * the visual-data renderers — the parts a plain API test cannot reach.
 *
 * Usage: node scripts/testFrontend.js --spawn
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');

// Private, collision-proof port by default — attaching to a pre-existing
// server would validate stale code rather than the working tree.
const PORT = process.env.TEST_PORT || process.env.PORT || String(3600 + Math.floor(Math.random() * 200));
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.join(__dirname, '..');

let passed = 0, failed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; failures.push(`${name}${detail ? ` — ${detail}` : ''}`); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

// ── Minimal DOM shim ─────────────────────────────────────────

function makeEl(id, tag = 'div') {
  const classes = new Set();
  const el = {
    id,
    tagName: tag.toUpperCase(),
    _html: '',
    textContent: '',
    value: '',
    src: '',
    title: '',
    style: {},
    dataset: {},
    children: [],
    scrollTop: 0,
    scrollHeight: 0,
    classList: {
      add(...c) { c.forEach((x) => x && classes.add(x)); },
      remove(...c) { c.forEach((x) => classes.delete(x)); },
      contains(c) { return classes.has(c); },
      toggle(c, f) {
        const on = f === undefined ? !classes.has(c) : !!f;
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
      _set: classes,
    },
    appendChild(c) { el.children.push(c); return c; },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    setAttribute() {},
    getAttribute() { return null; },
    querySelector() { return null; },
    closest() { return null; },
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v) { el._html = String(v); },
  });
  // In a real browser `className` and `classList` are two views of the same
  // token list. The page mixes both styles (setMode assigns className,
  // renderComparisonVisual toggles classList), so the shim has to keep them
  // in sync or the assertions below would test nothing.
  Object.defineProperty(el, 'className', {
    get() { return [...classes].join(' '); },
    set(v) {
      classes.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
  });
  return el;
}

function buildDom(html) {
  const ids = [...new Set([...html.matchAll(/id="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]))];
  const els = new Map();
  for (const id of ids) els.set(id, makeEl(id));
  return { ids, els };
}

function makeSandbox(dom, onError) {
  const document = {
    getElementById(id) {
      if (!dom.els.has(id)) {
        // The script only ever touches ids that exist in the markup; a miss is
        // a real bug and must surface rather than silently return null.
        onError(new Error(`getElementById('${id}') has no matching element in index.html`));
        return makeEl(id);
      }
      return dom.els.get(id);
    },
    createElement: (tag) => makeEl(`__created_${tag}`, tag),
    addEventListener() {},
    querySelector: () => null,
  };

  const sandbox = {
    document,
    window: { location: { origin: BASE }, __sug: undefined },
    console: { log() {}, warn() {}, error() {} },
    fetch: (url, opts) => fetch(url, opts),
    setTimeout, clearTimeout, setInterval, clearInterval,
    AbortController, AbortSignal,
    URL: { createObjectURL: () => 'blob:stub', revokeObjectURL() {} },
    Image: class { constructor() { this.width = 0; this.height = 0; } },
    Math, JSON, Date, Number, String, Array, Object, Boolean, RegExp, Error, Promise, Map, Set,
    encodeURIComponent, decodeURIComponent, parseInt, parseFloat, isNaN,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  return sandbox;
}

// ── Server lifecycle ─────────────────────────────────────────

async function waitForServer(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return true; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function run() {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

  console.log('\n── 1. Markup contract ─────────────────────────');
  const dom = buildDom(html);
  const need = [
    'comparePanel', 'chatPanel', 'inputA', 'inputB', 'runCompareBtn',
    'cmpSpriteA', 'cmpSpriteB', 'cmpNameA', 'cmpNameB', 'cmpTypesA', 'cmpTypesB',
    'cmpHeadline', 'cmpEdgeLine', 'cmpLegend', 'cmpRadarSvg',
    'compareResult', 'cmpQuickPicks', 'compareDisplayContainer',
    'radarSvg', 'topSprite', 'candidateArea', 'imageInput', 'statusIndicator',
    'slotAFilled', 'slotASprite', 'slotAName', 'slotATypes', 'slotAEmpty',
    'slotBFilled', 'slotBSprite', 'slotBName', 'slotBTypes', 'slotBEmpty',
  ];
  const missing = need.filter((id) => !dom.ids.includes(id));
  check('all required element ids exist', missing.length === 0, missing.join(', '));

  console.log('\n── 2. Script extraction & syntax ──────────────');
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  check('exactly one inline script block', blocks.length === 1, `got ${blocks.length}`);
  const source = blocks[0] || '';
  let syntaxOk = true;
  try { new vm.Script(source, { filename: 'index.inline.js' }); }
  catch (e) { syntaxOk = false; check('inline script parses', false, e.message); }
  if (syntaxOk) check('inline script parses', true);

  // Every static id referenced by the script must exist in the markup.
  const refs = [...new Set([...source.matchAll(/getElementById\(['"`]([A-Za-z0-9_-]+)['"`]\)/g)].map((m) => m[1]))];
  const deadRefs = refs.filter((r) => !dom.ids.includes(r));
  check('no getElementById points at a missing element', deadRefs.length === 0, deadRefs.join(', '));

  console.log('\n── 3. Boot the page script ────────────────────');
  const errors = [];
  const sandbox = makeSandbox(dom, (e) => errors.push(e));
  const ctx = vm.createContext(sandbox);
  try {
    vm.runInContext(source, ctx, { filename: 'index.inline.js' });
    check('page script boots without throwing', true);
  } catch (e) {
    check('page script boots without throwing', false, e.message);
    return false;
  }
  check('no bad getElementById lookups during boot', errors.length === 0,
    errors.map((e) => e.message).join(' | '));

  // Let the /api/health capability probe settle.
  await new Promise((r) => setTimeout(r, 800));
  check('status indicator picks up engine mode',
    /LOCAL|VISION/.test(dom.els.get('statusIndicator').textContent || ''),
    dom.els.get('statusIndicator').textContent);

  console.log('\n── 4. Mode switching ──────────────────────────');
  ctx.setMode('compare');
  check('compare panel becomes visible',
    dom.els.get('comparePanel').className.includes('flex'));
  check('chat panel is hidden',
    dom.els.get('chatPanel').className === 'hidden');
  check('quick picks are rendered',
    /巨沼怪/.test(dom.els.get('cmpQuickPicks').innerHTML || ''));
  ctx.setMode('chat');
  check('switching back restores the chat panel',
    dom.els.get('chatPanel').className.includes('flex') &&
    dom.els.get('comparePanel').className === 'hidden');
  ctx.setMode('compare');

  console.log('\n── 5. Slot selection (live /api/search) ───────');
  // Drive the search input the way a user typing would.
  const inputA = dom.els.get('inputA');
  inputA.value = '水狗';
  const sugA = dom.els.get('sugA');
  ctx.onSlotInput('A');
  await new Promise((r) => setTimeout(r, 900));
  const sugHtml = sugA.innerHTML || '';
  check('typing a nickname populates suggestions', /巨沼怪/.test(sugHtml), sugHtml.slice(0, 120));
  check('suggestion rows carry a sprite',
    /\/sprites\/260\.png/.test(sugHtml), sugHtml.slice(0, 200));

  // Enter picks the first suggestion.
  const first = sandbox.window.__sug?.A?.[0];
  check('first suggestion is 巨沼怪 (nickname 水狗)', first?.name === '巨沼怪', first?.name);
  ctx.selectSlot('A', first);
  check('slot A renders the sprite from the local mirror',
    dom.els.get('slotASprite').src === `${BASE}/sprites/260.png`,
    dom.els.get('slotASprite').src);
  check('slot A shows the name', dom.els.get('slotAName').textContent === '巨沼怪');
  check('slot A shows type badges', /type-badge/.test(dom.els.get('slotATypes').innerHTML || ''));

  console.log('\n── 6. Run the comparison ──────────────────────');
  ctx.selectSlot('B', { name: '火焰鸡' });
  await new Promise((r) => setTimeout(r, 2500));

  const resultHtml = dom.els.get('compareResult').innerHTML || '';
  check('slot B sprite falls back to /api/pokemon lookup',
    dom.els.get('slotBSprite').src === `${BASE}/sprites/257.png`,
    dom.els.get('slotBSprite').src);
  check('top screen switches to the compare layout',
    dom.els.get('compareDisplayContainer').className.includes('flex') &&
    !dom.els.get('compareDisplayContainer').className.includes('hidden'));
  check('single-Pokémon layout is hidden',
    dom.els.get('pokemonDisplayContainer').className.includes('hidden'));
  check('headline is rendered', (dom.els.get('cmpHeadline').textContent || '').length > 3,
    dom.els.get('cmpHeadline').textContent);
  check('headline names the advantaged side',
    /巨沼怪/.test(dom.els.get('cmpHeadline').textContent || ''),
    dom.els.get('cmpHeadline').textContent);
  check('effectiveness line shows both directions',
    /巨沼怪→火焰鸡 4x/.test(dom.els.get('cmpEdgeLine').innerHTML || '') &&
    /火焰鸡→巨沼怪 0.5x/.test(dom.els.get('cmpEdgeLine').innerHTML || ''),
    dom.els.get('cmpEdgeLine').innerHTML);
  check('legend counts stat wins',
    /胜 3 项/.test(dom.els.get('cmpLegend').innerHTML || ''),
    dom.els.get('cmpLegend').innerHTML);
  check('dual radar is drawn',
    (dom.els.get('cmpRadarSvg').innerHTML || '').split('<polygon').length - 1 >= 6,
    'polygon count');
  check('result panel contains the markdown table',
    /<table>/.test(resultHtml) && /种族值对比/.test(resultHtml));
  check('result panel contains the stat diff bars',
    /stat-row/.test(resultHtml) && /bar-a/.test(resultHtml) && /bar-b/.test(resultHtml));
  check('result panel contains the tactical notes',
    /对战要点/.test(resultHtml) && /4 倍弱点/.test(resultHtml));
  check('holo card is updated for the pair',
    dom.els.get('cardName').textContent === '巨沼怪 vs 火焰鸡',
    dom.els.get('cardName').textContent);
  check('all pipeline steps complete',
    [1, 2, 3, 4, 5].every((i) => dom.els.get(`step${i}`).className.includes('done')));

  console.log('\n── 7. Compare interactions ────────────────────');
  ctx.swapSlots();
  await new Promise((r) => setTimeout(r, 2500));
  check('swap exchanges A and B',
    dom.els.get('slotAName').textContent === '火焰鸡' &&
    dom.els.get('slotBName').textContent === '巨沼怪',
    `${dom.els.get('slotAName').textContent} / ${dom.els.get('slotBName').textContent}`);
  check('comparison is recomputed after swap',
    /火焰鸡→巨沼怪 0.5x/.test(dom.els.get('cmpEdgeLine').innerHTML || ''),
    dom.els.get('cmpEdgeLine').innerHTML);

  ctx.clearCompare();
  check('clear empties both slots',
    dom.els.get('slotAFilled').style.display === 'none' &&
    dom.els.get('slotBFilled').style.display === 'none');
  check('clear resets the result panel',
    /选择两只宝可梦/.test(dom.els.get('compareResult').innerHTML || ''));
  check('clear restores the pokéball top screen',
    !dom.els.get('pokeballContainer').className.includes('hidden'));

  console.log('\n── 8. Invalid pair handling ───────────────────');
  ctx.selectSlot('A', { name: '皮卡丘' });
  ctx.selectSlot('B', { name: '皮卡丘' });
  await new Promise((r) => setTimeout(r, 1800));
  check('same Pokémon shows the rejection message',
    /两只不同的宝可梦/.test(dom.els.get('compareResult').innerHTML || ''),
    (dom.els.get('compareResult').innerHTML || '').slice(0, 160));

  console.log('\n── 9. Image preprocessing contract ────────────');
  check('image pipeline targets PNG (offline decoder requirement)',
    /toDataURL\('image\/png'\)/.test(source) && /mimeType: 'image\/png'/.test(source));
  check('images are flattened over white',
    /fillStyle = '#ffffff'/.test(source));
  check('longest edge is capped', /MAX_EDGE = 512/.test(source));

  console.log('\n── 10. No stray console errors ────────────────');
  check('no unexpected getElementById misses at any point', errors.length === 0,
    errors.map((e) => e.message).slice(0, 3).join(' | '));

  return failed === 0;
}

(async () => {
  let child = null;
  if (process.argv.includes('--spawn')) {
    child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(PORT),
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
        JEV_ENDPOINT: 'http://127.0.0.1:9/v1/systemone',
        LLM_BASE_URL: 'http://127.0.0.1:9',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  }

  const up = await waitForServer();
  if (!up) {
    console.error(`\nServer did not come up on ${BASE}. Use --spawn or start it yourself.\n`);
    if (child) child.kill();
    process.exit(1);
  }

  let ok = false;
  try { ok = await run(); }
  catch (err) { console.error('Harness error:', err); }
  finally { if (child) child.kill(); }

  console.log('\n═══════════════════════════════════════════════');
  console.log(`  ${passed} passed, ${failed} failed`);
  console.log('═══════════════════════════════════════════════\n');
  if (failures.length) {
    console.log('Failures:');
    failures.forEach((f) => console.log(`  · ${f}`));
    console.log('');
  }
  process.exit(ok ? 0 : 1);
})();
