#!/usr/bin/env node
/**
 * extractGameData.js — 从《绿宝石386》修改器资源文件提取结构化数据
 * ------------------------------------------------------------------
 * 数据源：public/5.0版/*.txt（PokemonMemHack 修改器的对照表，UTF-16LE 编码）
 * 格式：{0x编号}\t{中文名}\t{日文名}\t{英文名}
 *
 * 输出到 data/：
 *   items.json       道具（id, 名称, 日文, 英文, 描述）
 *   skills.json      技能/招式（id, 名称, 日文, 英文, 描述）
 *   natures.json     性格（id, 名称, 日文, 英文）
 *   areas.json       地区/地点（id, 名称, 日文, 英文）
 *   species_cn.json  特性（id, 名称, 日文, 英文, 描述）
 *   pokemon_cn.json  386 只宝可梦编号→中文名（绿宝石官方汉化）
 *
 * 用法：node scripts/extractGameData.js
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SRC = path.join(__dirname, '..', 'public', '5.0版');
const OUT = path.join(__dirname, '..', 'data');

// 用系统 iconv 做 UTF-16LE -> UTF-8 转码（项目零依赖，不用第三方库）
function readUtf16(file) {
  const p = path.join(SRC, file);
  try {
    return execFileSync('iconv', ['-f', 'UTF-16LE', '-t', 'UTF-8', p], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  } catch (e) {
    // 回退：手动解码 UTF-16LE
    const buf = fs.readFileSync(p);
    let out = '';
    for (let i = 0; i + 1 < buf.length; i += 2) {
      out += String.fromCharCode(buf[i] | (buf[i + 1] << 8));
    }
    return out;
  }
}

/**
 * 解析一行 "{0x001}\t\t{中文}\t\t{日文}\t\t{英文}" 格式
 * 返回 { id, cn, jp, en }
 */
function parseLine(line) {
  // 提取 {0x...} 编号
  const idM = line.match(/\{(0x[0-9A-Fa-f]+|\d+)\}/);
  if (!idM) return null;
  let id = idM[1];
  if (/^0x/i.test(id)) id = parseInt(id, 16);
  else id = parseInt(id, 10);

  // 提取所有 {} 包裹的字段（去掉编号那一个）
  const fields = [...line.matchAll(/\{([^{}]*)\}/g)].map(m => m[1]);
  // fields[0] 是编号本身，后面依次是中文/日文/英文
  const cn = (fields[1] || '').trim();
  const jp = (fields[2] || '').trim();
  const en = (fields[3] || '').trim();
  return { id, cn, jp, en };
}

/** 读取并解析整个文件，返回 { 数字id: {cn,jp,en} } */
function parseList(file) {
  const text = readUtf16(file);
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.includes('{')) continue;
    const rec = parseLine(line);
    if (rec && (rec.cn || rec.en) && rec.cn !== '无' && rec.cn !== '') {
      out[rec.id] = { cn: rec.cn, jp: rec.jp, en: rec.en };
    }
  }
  return out;
}

/** 合并名称表 + 描述表（描述表通常多一个 description 字段） */
function parseWithDesc(nameFile, descFile) {
  const names = parseList(nameFile);
  const descs = parseList(descFile);
  const out = {};
  for (const id of Object.keys(names)) {
    out[id] = { ...names[id], desc: (descs[id] || {}).cn || '' };
  }
  return out;
}

function write(name, obj) {
  const p = path.join(OUT, name);
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
  console.log(`  ✓ ${name}  ${Object.keys(obj).length} 条`);
}

console.log('══════════════════════════════════════');
console.log('  提取绿宝石386 游戏数据（修改器资源）');
console.log('══════════════════════════════════════');

// 1. 道具（名称 + 描述）
write('items.json', parseWithDesc('ItemNameList.txt', 'ItemDescList.txt'));

// 2. 技能/招式（名称 + 描述）
write('skills.json', parseWithDesc('SkillNameList.txt', 'SkillDescList.txt'));

// 3. 性格
write('natures.json', parseList('PersonalityList.txt'));

// 4. 地区
write('areas.json', parseList('AreaNameList.txt'));

// 5. 特性（名称 + 描述）
write('species_cn.json', parseWithDesc('SpecNameList.txt', 'SpecDescList.txt'));

// 6. 宝可梦编号→中文名（绿宝石官方汉化）
write('pokemon_cn.json', parseList('BreedNameList.txt'));

console.log('\n完成。数据已写入 data/ 目录。');
