#!/usr/bin/env node
/**
 * buildLocationData.js — 重建绿宝石386 的 locations.json + 附加游戏数据
 * ------------------------------------------------------------------
 * 数据源（GBK 编码的 txt）：
 *   口袋妖怪绿宝石精灵捕捉表.txt       → locations.json（386只获得方式）
 *   精灵的携带物品.txt                  → held_items.json
 *   口袋妖怪绿宝石各城镇商店出售道具详解.txt → shops.json
 *
 * 用法：node scripts/buildLocationData.js
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SRC = path.join(__dirname, '..', 'public', '三代386通用资料大全', '三代386通用资料大全');
const OUT = path.join(__dirname, '..', 'data');

function readGbk(file) {
  const p = path.join(SRC, file);
  try {
    return execFileSync('iconv', ['-f', 'GBK', '-t', 'UTF-8', p], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  } catch (e) {
    const buf = fs.readFileSync(p);
    return buf.toString('utf8');
  }
}

// 现有的宝可梦编号→中文名（用 pokemon_cn.json，绿宝石官方汉化）
const pmcn = JSON.parse(fs.readFileSync(path.join(OUT, 'pokemon_cn.json'), 'utf8'));

/** 解析捕捉表： "001.妙蛙种子 / ——BULBASAUR / ——通信得到" */
function parseCaptureTable(text) {
  const locations = { _meta: { game: '口袋妖怪 绿宝石386 汉化版 v2.1', region: '丰缘', description: '精灵捕捉/获得方式（来源：口袋妖怪绿宝石精灵捕捉表）' } };
  const lines = text.split(/\r?\n/);
  let curNo = null, curName = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    // 编号.名称
    const head = line.match(/^(\d{3})\.(.+)$/);
    if (head) {
      curNo = parseInt(head[1], 10);
      curName = head[2].trim();
      continue;
    }
    // ——后面是英文名（全大写）或获得方式（中文）
    const method = line.match(/^——(.+)$/);
    if (method && curNo && curName) {
      const val = method[1].trim();
      // 跳过纯英文名行（如 BULBASAUR）
      if (/^[A-Za-z\s]+$/.test(val)) continue;
      // 获得方式行（含中文）
      locations[curName] = {
        game: '口袋妖怪 绿宝石386',
        region: '丰缘',
        no: curNo,
        obtain: val,
      };
      // 同时按编号索引，便于 chatbot 用 no 精确匹配（规避译名差异）
      locations['#' + curNo] = {
        game: '口袋妖怪 绿宝石386',
        region: '丰缘',
        name: curName,
        obtain: val,
      };
      curNo = null; curName = null;
    }
  }
  return locations;
}

/** 解析携带物品表 */
function parseHeldItems(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/№\s*(\d{3})\s*([^\s：:]+)\s*[：:]\s*(.+)/);
    if (m) {
      const no = parseInt(m[1], 10);
      const name = m[2].trim();
      const held = m[3].trim();
      if (held && held !== '无') out[name] = { no, held };
    }
  }
  return out;
}

/** 解析城镇商店表 */
function parseShops(text) {
  const out = {};
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let curTown = null;
  for (const line of lines) {
    const parts = line.split(/\s+/);
    const first = parts[0] || '';
    // 城镇行特征：第一个字段是中文，第二个字段是日文片假名/平假名（含「市/镇」），且没有英文大写字段
    // 道具行特征：第一个字段中文，但后面有英文大写字段（POKE BALL 等）
    const hasEnglish = /[A-Za-z]{3,}/.test(line) && /[A-Z]{2,}/.test(line);
    const isTown = /^[\u4e00-\u9fa5]+[市区镇村家商铺]$/.test(first) && !hasEnglish;
    if (isTown) {
      curTown = first;
      out[curTown] = [];
      continue;
    }
    // 道具行：第一个字段是中文名
    if (curTown && /^[\u4e00-\u9fa5]/.test(first)) {
      // 排除描述性行（如"恢复毒状态"这类纯说明，通常没有日文/英文字段）
      if (parts.length >= 2) {
        out[curTown].push(first);
      }
    }
  }
  // 去重并去空城
  for (const k of Object.keys(out)) {
    out[k] = [...new Set(out[k])];
    if (!out[k].length) delete out[k];
  }
  return out;
}

console.log('重建绿宝石386 游戏数据…');

const capture = parseCaptureTable(readGbk('口袋妖怪绿宝石精灵捕捉表.txt'));
fs.writeFileSync(path.join(OUT, 'locations.json'), JSON.stringify(capture, null, 2), 'utf8');
console.log(`  ✓ locations.json  ${Object.keys(capture).filter(k => !k.startsWith('_')).length} 只宝可梦`);

const held = parseHeldItems(readGbk('精灵的携带物品.txt'));
fs.writeFileSync(path.join(OUT, 'held_items.json'), JSON.stringify(held, null, 2), 'utf8');
console.log(`  ✓ held_items.json  ${Object.keys(held).length} 条携带物品`);

const shops = parseShops(readGbk('口袋妖怪绿宝石各城镇商店出售道具详解.txt'));
fs.writeFileSync(path.join(OUT, 'shops.json'), JSON.stringify(shops, null, 2), 'utf8');
console.log(`  ✓ shops.json  ${Object.keys(shops).length} 个城镇商店`);

console.log('\n完成。');
