/**
 * build_single_html.js — 构建可部署的 demo 站点（单应用、双页面）
 *
 * 结构（dist-all/）：
 *   pokemon-demo.html   主 demo：图鉴问答 / 对比 / 对战 / 图片识别（本地引擎，无后端依赖）
 *   game/               游戏实战站：mGBA + rom.gba + 预置存档 rom.sa1
 *   server.py           静态服务器：/game/* 加 COOP/COEP（SAB 必须），其余路径不加
 *                       （主 demo 引用外部 CDN，加了 COEP 会被拦截，所以按路径区分）
 *
 * 跳转关系：主 demo 的「进游戏实战」/「🎮 游戏实战」→ 同源 /game/（target=_blank），
 * 天然零冲突；游戏页首次打开自动载入预置存档 rom.sa1。
 *
 * 运行：node scripts/build_single_html.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const dataDir = path.join(ROOT, 'data');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(dataDir, p), 'utf8'));

// ── 1. 数据 ────────────────────────────────────────────────
const imageFp = readJson('pokemon/image_fingerprints.json');
const slimFp = (imageFp.entries || []).map((e) => ({
  no: e.no, name: e.name, enName: e.enName, types: e.types, typeNames: e.typeNames,
  color: e.color, total: e.total, sprite: e.sprite, fp: e.fp,
}));

const __DATA = {
  index: readJson('pokemon/index.json'),
  aliases: readJson('pokemon/aliases.json'),
  typeChart: readJson('type_chart.json'),
  eliteFour: readJson('eliteFour.json'),
  moveMeta: readJson('pokemon/move_meta.json'),
  moves: readJson('pokemon/moves.json'),
  locations: readJson('locations.json'),
  imageFp: { entries: slimFp },
  outOfScope: readJson('out_of_scope.json'),
  pinyin: readJson('pokemon/pinyin.json'),
  storyDetail: readJson('story_detail.json'),
  items: readJson('items.json'),
  skills: readJson('skills.json'),
  natures: readJson('natures.json'),
  speciesCn: readJson('species_cn.json'),
};

// ── 2. engine.js（本地引擎 + fetch 拦截）───────────────────
const engine = fs.readFileSync(path.join(ROOT, 'docs', 'engine.js'), 'utf8');

// ── 3. 主界面 ──────────────────────────────────────────────
let html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
// 保留页内指向 /game/ 的链接原样 —— 部署结构里 /game/ 真实存在（同源跳转）。

// ── 组装主 demo ────────────────────────────────────────────
const dataScript = `<script>window.__DATA=${JSON.stringify(__DATA).replace(/</g, '\\u003c')};</script>`;
const engineScript = `<script>${engine}</script>`;
const gameEntry = buildGameEntry();

html = html.replace('</head>',
  dataScript + '\n' + engineScript + '\n' + gameEntry + '\n</head>');

// ── 4. 组装部署目录 dist-all/ ──────────────────────────────
const outDir = path.join(ROOT, 'dist-all');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, 'game'), { recursive: true });

fs.writeFileSync(path.join(outDir, 'pokemon-demo.html'), html);
for (const f of ['index.html', 'mgba.js', 'mgba.wasm', 'rom.gba', 'rom.sa1']) {
  fs.copyFileSync(path.join(ROOT, 'public', 'game', f), path.join(outDir, 'game', f));
}
fs.writeFileSync(path.join(outDir, 'server.py'), getServerPy());

const mb = (fs.statSync(path.join(outDir, 'pokemon-demo.html')).size / 1024 / 1024).toFixed(2);
console.log('✅ 已构建部署目录:', outDir);
console.log('   主 demo:', mb, 'MB（不含模拟器，体积较之前减半）');
console.log('   game/:  mGBA + rom.gba(16MB) + 预置存档 rom.sa1');
console.log('   server.py: 静态服务 + 按路径注入 COOP/COEP');

/**
 * 主 demo 的游戏入口：顶部加「🎮 游戏实战」按钮 → 同源 /game/（新标签打开）。
 * 对战页里原有的 <a href="/game/..."> 保持原样（部署后该路径真实存在）。
 */
function buildGameEntry() {
  return `<script>
(function () {
  'use strict';
  window.addEventListener('DOMContentLoaded', function () {
    var t = setInterval(function () {
      var bar = document.querySelector('header') || document.querySelector('nav')
        || document.querySelector('body > div:first-child');
      if (!bar) return;
      clearInterval(t);
      var a = document.createElement('a');
      a.href = '/game/';
      a.target = '_blank';
      a.rel = 'noopener';
      a.title = '打开游戏实战（新标签页）';
      a.textContent = '\\uD83C\\uDFAE 游戏实战';
      a.className = 'bg-slate-800 hover:bg-slate-700 text-white px-3 py-1.5 rounded border border-black shadow-[2px_2px_0px_#000] text-sm inline-flex items-center gap-1 cursor-pointer';
      bar.appendChild(a);
    }, 300);
  });
})();
</script>`;
}

/**
 * 部署服务器：静态托管 + 按路径注入跨域隔离头。
 * - /game/* 加 COOP/COEP/CORP（mGBA 的 SharedArrayBuffer 必需）
 * - 其余路径不加（主 demo 的 Tailwind/FontAwesome/Google Fonts CDN 资源
 *   不带 CORP 头，全局 COEP 会把它们全部拦截）
 * - html 不缓存（便于更新），ROM/wasm 长缓存
 */
function getServerPy() { return `"""
dist-all 静态服务器：/game/* 注入 COOP/COEP（mGBA SharedArrayBuffer 必需），
其余路径不注入（主 demo 的外部 CDN 资源会被全局 COEP 拦截）。
启动：PORT=8000 python server.py
"""
import http.server
import os

ROOT = os.path.dirname(os.path.abspath(__file__))


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def do_GET(self):
        # 根路径 -> 主 demo（保留 query，如分享码）
        if self.path.split('?')[0] == '/':
            q = self.path[self.path.find('?'):] if '?' in self.path else ''
            self.path = '/pokemon-demo.html' + q
        super().do_GET()

    def end_headers(self):
        path = self.path.split('?')[0]
        if path == '/game' or path.startswith('/game/'):
            self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
            self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
            self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        if path.endswith('.html') or path == '/pokemon-demo.html':
            self.send_header('Cache-Control', 'no-cache')
        else:
            self.send_header('Cache-Control', 'public, max-age=86400')
        super().end_headers()

    def log_message(self, fmt, *args):
        print('[site] %s' % (fmt % args))


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 8000))
    http.server.ThreadingHTTPServer(('0.0.0.0', port), Handler).serve_forever()
`;
}
