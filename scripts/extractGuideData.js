/**
 * extractGuideData.js —— 从「通用资料大全」提取结构化数据
 * --------------------------------------------------------------
 * 输入：tmp_guide/*.utf8.txt（已由 GBK 转码）
 * 输出（data/）：
 *   evolutions.json   进化链（byNo：编号 → [{to, toName, condition}]）
 *   breeding.json     繁殖/生蛋规则（α 概率表 + 个体值遗传）
 *   shops_detail.json 商店详解（城镇 → [{name,en,desc}]）
 *   story_detail.json 详细剧情流程（按章切分全文）
 *
 * 用法：node scripts/extractGuideData.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const GUIDE = path.join(ROOT, 'tmp_guide');
const DATA = path.join(ROOT, 'data');

function read(name) {
  return fs.readFileSync(path.join(GUIDE, name), 'utf8');
}

/* ─────────────────── 1. 进化表 → evolutions.json ─────────────────── */
function extractEvolutions() {
  const text = read('精灵进化表.utf8.txt');
  const lines = text.split(/\r?\n/);

  // 实体：{ no, name, condition? }；从 "no.014树皮虫（lv07）" 片段解析
  function parseEntity(seg) {
    const m = seg.match(/^[Nn]o\.?\s*(\d{1,3})\s*([^（(]*?)\s*(?:[（(]([^）)]*)[）)])?$/);
    if (!m) return null;
    const no = parseInt(m[1], 10);
    if (!(no >= 1 && no <= 386)) return null;
    const name = (m[2] || '').trim();
    const cond = (m[3] || '').trim();
    if (!name) return null;
    return { no, name, condition: cond };
  }

  // 归一化条件：lv07 → Lv.7；石头名 → 「XX之石」等原文保留
  function normCond(c) {
    if (!c) return '';
    const lv = c.match(/^lv\.?\s*(\d{1,3})$/i);
    if (lv) return `Lv.${parseInt(lv[1], 10)}`;
    if (/亲密度/.test(c)) return '亲密度';
    if (/通信/.test(c)) return '通信交换';
    if (/美丽/.test(c)) return '美丽度';
    return c; // 「水之石」「月之石」等直接保留
  }

  const links = [];            // { from:{no,name}, to:{no,name}, condition }
  const genLines = [];         // 跳过的分支/生蛋说明行

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    // 分支行：┌（条件）→no.XXX  或  no.XXX┤  或  └（条件）→no.YYY
    // 这些行是上一行最后一个实体的额外进化目标
    if (/[┌└┤┘│↑←]/.test(line)) {
      // 提取分支目标（可能形如 "┌（水之石）→no.249快泳蛙"）
      const branch = line.match(/[（(]([^）)]+)[）)]?\s*→?\s*[Nn]o\.?\s*(\d{1,3})\s*([^\s（(（]*)/);
      if (branch && links.length) {
        const cond = normCond(branch[1]);
        const no = parseInt(branch[2], 10);
        const name = (branch[3] || '').trim();
        const last = links[links.length - 1];
        if (last && no >= 1 && no <= 386 && name) {
          // 分支目标与主链同级（同一个 from）
          links.push({ from: { ...last.from }, to: { no, name }, condition: cond });
        }
      }
      // "└───（生蛋）←────┘" 生蛋回链：说明前形态由生蛋获得，忽略（不影响进化方向数据）
      genLines.push(line);
      continue;
    }

    // 主链行：A（cond1）→B（cond2）→C
    // 条件写在「来源实体」的括号里：no.001青蛙（lv16）→no.002牛娃 表示青蛙16级进化成牛蛙
    const segs = line.split('→').map(s => s.trim()).filter(Boolean);
    const entities = segs.map(parseEntity);
    if (entities.length >= 2 && entities.every(e => e)) {
      for (let i = 0; i < entities.length - 1; i++) {
        links.push({
          from: { no: entities[i].no, name: entities[i].name },
          to: { no: entities[i + 1].no, name: entities[i + 1].name },
          condition: entities[i].condition ? normCond(entities[i].condition) : '',
        });
      }
    }
  }

  // 组装 byNo：编号 → 下一形态列表
  const byNo = {};
  for (const l of links) {
    const key = String(l.from.no).padStart(3, '0');
    if (!byNo[key]) byNo[key] = { name: l.from.name, evolvesTo: [] };
    // 去重（同目标同条件）
    if (!byNo[key].evolvesTo.some(t => t.no === l.to.no && t.condition === l.condition)) {
      byNo[key].evolvesTo.push({ no: l.to.no, name: l.to.name, condition: l.condition || '未知' });
    }
  }
  // 反向：谁进化成我（byNo[to] 的 evolvesFrom 可由 evolvesTo 推出，不冗余存储）

  return {
    _meta: {
      source: '精灵进化表（通用资料大全）',
      note: '386 版重编图鉴：No.001-202 为丰缘新 PM，No.203-386 为关都/城都 PM 的 386 重编号。名字为汉化版原文（部分与官方译名不同），以编号为准关联图鉴。分支进化已展开为多条记录；「生蛋获得前形态」的回链未计入进化方向。',
      totalLinks: links.length,
      totalSpecies: Object.keys(byNo).length,
    },
    byNo,
  };
}

/* ─────────────────── 2. 繁殖指南 → breeding.json ─────────────────── */
function extractBreeding() {
  const text = read('精灵繁殖指南.utf8.txt');
  const alphaTable = [
    { trainerIdDiff: true,  speciesSame: true,  alpha: 70, note: 'ID不同+种族相同：最容易出蛋' },
    { trainerIdDiff: false, speciesSame: true,  alpha: 50, note: '自己的两只+种族相同' },
    { trainerIdDiff: true,  speciesSame: false, alpha: 50, note: 'ID不同+种族不同' },
    { trainerIdDiff: false, speciesSame: false, alpha: 20, note: '自己的两只+种族不同：最难出蛋' },
  ];
  return {
    _meta: {
      source: '精灵繁殖指南（通用资料大全）',
      note: '种族相同 = 双方编号相同或双方有进化关系。生蛋分组见图鉴各 PM 的 egg_groups 字段。',
    },
    eggMechanics: '将一对可生蛋的精灵放进饲育屋后，每走 256 步就有几率出现蛋，出蛋几率 = α ÷ 100',
    alphaTable,
    ivInheritance: {
      rule: '子女的个体值任意三项遗传自父母：一项来自父方，一项来自母方，第三项随机取父方或母方',
    },
  };
}

/* ─────────────────── 3. 商店详解 → shops_detail.json ─────────────────── */
function extractShops() {
  const text = read('口袋妖怪绿宝石各城镇商店出售道具详解.utf8.txt');
  const lines = text.split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const towns = {};
  let town = null;

  const hasKana = (s) => /[\u3040-\u30ff]/.test(s);
  const isAscii = (s) => /^[A-Za-z0-9'’.\- ]+$/.test(s);

  for (const line of lines) {
    // 城镇行：中文名 + 日文地名（タウン/シティ）结尾，或已知特殊行
    const isTown = (hasKana(line) && /(タウン|シティ|どおり|商铺)$/.test(line))
      || /^卡依市“大海之家”$/.test(line)
      || /^大挑战区挑战值交换处$/.test(line)
      || /^飞音镇中药店$/.test(line);
    if (isTown) {
      // 取中文名部分（假名前的中文 + 保留特殊标记）
      town = line.split(/[\u3040-\u30ff]/)[0].trim().replace(/[""]$/g, '');
      if (/中药店/.test(line)) town = '飞音镇中药店';
      if (/露天/.test(line)) town = '卡依市露天商铺';
      if (/大海之家/.test(line)) town = '卡依市“大海之家”';
      if (/大挑战区/.test(line)) town = '大挑战区挑战值交换处';
      if (/^阿田市/.test(line)) town = '阿田市';
      if (!towns[town]) towns[town] = [];
      continue;
    }
    if (!town) continue;

    // 道品行：token 流 = [中文名] [日文?] [英文?] [说明...]
    const tokens = line.split(' ').filter(Boolean);
    if (!tokens.length) continue;
    const name = tokens[0];
    if (name.length < 2 || /^[（(]/.test(name)) continue;
    const item = { name };
    let rest = tokens.slice(1);
    // 日文 token
    if (rest.length && hasKana(rest[0])) { item.jp = rest[0]; rest = rest.slice(1); }
    // 英文 token（可能连续多个，直到遇到中文 token）
    const enParts = [];
    while (rest.length && isAscii(rest[0])) { enParts.push(rest[0]); rest = rest.slice(1); }
    if (enParts.length) item.en = enParts.join(' ');
    const desc = rest.join(' ').trim();
    if (desc) item.desc = desc;
    // 合并 TM 编号被拆开的情况（如 "技能机器1"+"0" → "技能机器10"）
    if (/^(技能机器|秘传机)\d+$/.test(name) || /^\d+$/.test(name)) {
      // 已在上面处理不了，跳过纯数字 token 的场景由下方并入
    }
    towns[town].push(item);
  }
  // 后处理：TM/HM 编号被空格拆开（"技能机器1 0"→tokens[0]="技能机器1", tokens[1]="0"）
  // 与孤立的纯中文说明行并入上一条
  for (const t of Object.keys(towns)) {
    const merged = [];
    for (const it of towns[t]) {
      const prev = merged[merged.length - 1];
      if (/^\d+$/.test(it.name) && prev && /^(技能机器|秘传机)/.test(prev.name)) {
        prev.name += it.name;                    // 技能机器1 + 0 → 技能机器10
        if (it.en) prev.en = it.en;
        if (it.desc) prev.desc = it.desc;
        continue;
      }
      if (!it.jp && !it.en && !it.desc && it.name.length > 6) {
        // 可能是误判行，仍保留（保守）
      }
      merged.push(it);
    }
    // 去重
    const seen = new Set();
    towns[t] = merged.filter(it => {
      const k = it.name + '|' + (it.desc || '');
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  return {
    _meta: { source: '口袋妖怪绿宝石各城镇商店出售道具详解（通用资料大全）' },
    towns,
  };
}

/* ─────────────────── 4. 剧情详细 → story_detail.json ─────────────────── */
function extractStoryDetail() {
  const text = read('详细剧情流程.utf8.txt');
  // 章节标题形如 "Chapter 1——冒险之伊始"（空格数量不定）
  const chapters = [];
  const re = /Chapter\s*(\d+)\s*[—–-]+\s*(.+)/g;
  const marks = [];
  let m;
  while ((m = re.exec(text)) !== null) marks.push({ idx: m.index, no: parseInt(m[1], 10), title: m[2].trim() });
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].idx : text.length;
    let body = text.slice(marks[i].idx + marks[i].title.length + marks[i].no.toString().length + 8, end)
      .split(/\r?\n/).map(l => l.trim()).filter(Boolean).join('\n');
    // 清理多余空行
    body = body.replace(/\n{3,}/g, '\n\n').trim();
    chapters.push({ chapter: marks[i].no, title: marks[i].title, text: body });
  }
  return {
    _meta: {
      source: '详细剧情流程（通用资料大全）',
      note: '绿宝石386 详细文字攻略全文，按 Chapter 切分。注意：原文的宝可梦编号为日版绿宝石编号（如 No.001 キモリ=木守宫），与 386 重编图鉴不同。',
      totalChapters: chapters.length,
    },
    chapters,
  };
}

/* ─────────────────── main ─────────────────── */
function main() {
  const out = {
    'evolutions.json': extractEvolutions(),
    'breeding.json': extractBreeding(),
    'shops_detail.json': extractShops(),
    'story_detail.json': extractStoryDetail(),
  };
  for (const [file, data] of Object.entries(out)) {
    fs.writeFileSync(path.join(DATA, file), JSON.stringify(data, null, 2), 'utf8');
    const size = fs.statSync(path.join(DATA, file)).size;
    console.log(`✓ ${file} (${(size / 1024).toFixed(1)} KB)`);
  }
  // 摘要
  const evo = out['evolutions.json'];
  console.log(`  进化链: ${evo._meta.totalLinks} 条 / ${evo._meta.totalSpecies} 只 PM`);
  const shops = out['shops_detail.json'];
  console.log(`  商店: ${Object.keys(shops.towns).length} 个城镇`);
  const story = out['story_detail.json'];
  console.log(`  剧情: ${story._meta.totalChapters} 章`);
}

main();
