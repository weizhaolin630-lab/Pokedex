/**
 * Module 13: Comparison builder
 *
 * Single source of truth for "A vs B" analysis. Consumed by:
 *   - modules/router.js     (natural-language compare route)
 *   - POST /api/compare     (the front-end's two-slot compare panel)
 *
 * It is intentionally pure: it takes two records (or two names) and returns
 * a fully-derived, render-ready structure — no network, no LLM, no state.
 */

const dataset = require('./localDataset');

const STAT_KEYS = ['hp', 'atk', 'def', 'spAtk', 'spDef', 'spe'];
const STAT_LABELS = { hp: 'HP', atk: '攻击', def: '防御', spAtk: '特攻', spDef: '特防', spe: '速度' };

/** Per-stat diff rows, with the winner already decided. */
function statRows(a, b) {
  return STAT_KEYS.map((key) => {
    const va = a.stats?.[key] ?? 0;
    const vb = b.stats?.[key] ?? 0;
    return {
      key,
      label: STAT_LABELS[key],
      a: va,
      b: vb,
      diff: va - vb,
      winner: va > vb ? 'a' : vb > va ? 'b' : 'tie',
    };
  });
}

/** Which single stat each side wins the most of. */
function statSummary(rows) {
  let a = 0, b = 0, tie = 0;
  for (const r of rows) {
    if (r.winner === 'a') a++;
    else if (r.winner === 'b') b++;
    else tie++;
  }
  return { a, b, tie };
}

/**
 * Resolve an input (name / alias / number / record) to a full record.
 * A fuzzy fallback is allowed, but only above a confidence floor — otherwise
 * "不存在xyz" would silently resolve to whichever entry shares a bigram.
 * @returns {object|null}
 */
const FUZZY_FLOOR = 0.7;

function resolve(input) {
  if (!input) return null;
  if (typeof input === 'object' && input.types) return input;
  const raw = String(input).trim();
  if (!raw) return null;

  const exact = dataset.findPokemon(raw);
  if (exact) return exact;

  const fuzzy = dataset.fuzzySearch(raw, 1)[0];
  if (fuzzy && fuzzy._match_score >= FUZZY_FLOOR) return fuzzy;
  return null;
}

/**
 * Build a complete comparison.
 * @param {object|string} inputA
 * @param {object|string} inputB
 * @returns {object} { ok, a, b, stats, totals, effectiveness, advantages, verdict, ... }
 */
function build(inputA, inputB) {
  const a = resolve(inputA);
  const b = resolve(inputB);

  if (!a || !b) {
    return {
      ok: false,
      missing: [!a ? String(inputA ?? '') : null, !b ? String(inputB ?? '') : null].filter(Boolean),
      error: '未能解析出两只宝可梦',
    };
  }
  if (a.no === b.no) {
    // Legal but pointless — the UI reports it instead of rendering a mirror.
    return { ok: false, same: true, a: snapshot(a), b: snapshot(b), error: '请选择两只不同的宝可梦' };
  }

  const rows = statRows(a, b);
  const wins = statSummary(rows);
  const effectiveness = dataset.getTypeEffectiveness(a, b);

  const fwd = effectiveness.forward_multiplier;
  const bwd = effectiveness.backward_multiplier;

  // Advantaged side by *attack* multiplier — this is the headline.
  const attackEdge = fwd > bwd ? 'a' : bwd > fwd ? 'b' : 'tie';
  const totalEdge = a.total > b.total ? 'a' : b.total > a.total ? 'b' : 'tie';

  const label = (side) => (side === 'a' ? a.name : side === 'b' ? b.name : '双方');
  const edgeCn = (m) => dataset.labelFor(m);

  // Composite score: attacking edge dominates, stat spread breaks the tie.
  const composite = {
    a: (fwd - bwd) * 2 + (a.total - b.total) / 100,
    b: (bwd - fwd) * 2 + (b.total - a.total) / 100,
  };
  const overall = composite.a > composite.b ? 'a' : composite.b > composite.a ? 'b' : 'tie';

  const verdictParts = [];
  verdictParts.push(
    attackEdge === 'tie'
      ? `双方互相打击的倍率相当（${fwd}x）`
      : `${label(attackEdge)}的招式打对手更疼（${edgeCn(attackEdge === 'a' ? fwd : bwd)} vs ${edgeCn(attackEdge === 'a' ? bwd : fwd)}）`
  );
  verdictParts.push(
    totalEdge === 'tie'
      ? `种族值总和持平（${a.total}）`
      : `${label(totalEdge)}种族值更高（${Math.max(a.total, b.total)} vs ${Math.min(a.total, b.total)}，差 ${Math.abs(a.total - b.total)}）`
  );
  verdictParts.push(
    wins.a === wins.b ? `六维中各胜 ${wins.a} 项` : `${label('a')} 胜 ${wins.a} 项 / ${label('b')} 胜 ${wins.b} 项`
  );

  return {
    ok: true,
    a: snapshot(a),
    b: snapshot(b),
    stats: rows,
    totals: {
      a: a.total, b: b.total, diff: a.total - b.total,
      winner: totalEdge,
    },
    stat_wins: wins,
    effectiveness,
    defence: { a: dataset.defenceProfileOf(a), b: dataset.defenceProfileOf(b) },
    advantages: {
      attack_edge: attackEdge,
      total_edge: totalEdge,
      overall_winner: overall,
      composite: { a: +composite.a.toFixed(2), b: +composite.b.toFixed(2) },
    },
    verdict: verdictParts.join('；'),
    headline:
      overall === 'tie'
        ? `${a.name} 与 ${b.name} 势均力敌`
        : `${label(overall)} 综合占优`,
    notes: buildNotes(a, b, fwd, bwd),
    generated_by: 'local-comparison-v1',
  };
}

/** Compact projection used inside the comparison payload. */
function snapshot(p) {
  return {
    no: p.no,
    name: p.name,
    enName: p.enName,
    jpName: p.jpName,
    genus: p.genus,
    types: p.types,
    typeNames: p.typeNames,
    stats: p.stats,
    total: p.total,
    abilities: p.abilities,
    hiddenAbility: p.hiddenAbility,
    height: p.height,
    weight: p.weight,
    catchRate: p.catchRate,
    eggGroups: p.eggGroups,
    evolutionChain: p.evolutionChain,
    defence: p.defence,
    signatureMoves: p.signatureMoves,
    entry: p.entry,
    strategy: p.strategy,
    sprite: dataset.spriteUrl(p),
  };
}

/** Short, data-derived tactical remarks (no invented facts). */
function buildNotes(a, b, fwd, bwd) {
  const notes = [];

  // Quad-weakness callout: 4x means "never switch in on this type".
  for (const side of [a, b]) {
    const qw = side.defence?.quadWeak || [];
    if (qw.length) notes.push(`${side.name} 存在 4 倍弱点：${qw.map(dataset.typeCn).join('、')}`);
  }
  for (const side of [a, b]) {
    const im = side.defence?.immune || [];
    if (im.length) notes.push(`${side.name} 免疫：${im.map(dataset.typeCn).join('、')}`);
  }

  if (fwd >= 2 && bwd <= 0.5) notes.push(`${b.name} 抵抗 ${a.name} 的属性打击，${a.name} 需依赖非本系招式`);
  if (bwd >= 2 && fwd <= 0.5) notes.push(`${a.name} 抵抗 ${b.name} 的属性打击，${b.name} 需依赖非本系招式`);
  if (fwd === 0) notes.push(`${a.name} 的属性攻击对 ${b.name} 完全无效`);
  if (bwd === 0) notes.push(`${b.name} 的属性攻击对 ${a.name} 完全无效`);

  const speedDiff = (a.stats?.spe ?? 0) - (b.stats?.spe ?? 0);
  if (Math.abs(speedDiff) >= 20) {
    const faster = speedDiff > 0 ? a : b;
    notes.push(`${faster.name} 速度领先 ${Math.abs(speedDiff)} 点，可优先出手`);
  } else {
    notes.push(`双方速度接近（${a.stats?.spe} / ${b.stats?.spe}），先手需看努力值与性格`);
  }

  return notes;
}

// ── Presentation ─────────────────────────────────────────────

const MARK = { a: '▲', b: '▼', tie: '＝' };

/**
 * Render a built comparison as Markdown. Used by the chat route and by
 * POST /api/compare (so both surfaces show identical numbers).
 * @param {object} cmp output of build()
 * @returns {string}
 */
function toMarkdown(cmp) {
  if (!cmp || !cmp.ok) {
    if (cmp?.same) return `## 对比无效\n\n${cmp.error}。`;
    const m = (cmp?.missing || []).join('、');
    return `## 对比失败\n\n未能识别：${m || '输入'}\n\n请检查名称拼写，或直接输入全国图鉴编号（如 025）。`;
  }

  const { a, b, effectiveness: ef } = cmp;
  let md = `## ${a.name} VS ${b.name}\n`;
  md += `**综合结论**：${cmp.headline}\n\n`;
  md += `${cmp.verdict}\n\n`;

  md += `### 基础信息\n`;
  md += `| 项目 | ${a.name} | ${b.name} |\n|------|------|------|\n`;
  md += `| 编号 | No.${a.no} | No.${b.no} |\n`;
  md += `| 属性 | ${(a.typeNames || []).join(' / ')} | ${(b.typeNames || []).join(' / ')} |\n`;
  md += `| 分类 | ${a.genus || '—'} | ${b.genus || '—'} |\n`;
  md += `| 特性 | ${a.abilities || '—'} | ${b.abilities || '—'} |\n`;
  md += `| 身高/体重 | ${a.height || '—'} / ${a.weight || '—'} | ${b.height || '—'} / ${b.weight || '—'} |\n`;
  md += `| 捕捉率 | ${a.catchRate ?? '—'} | ${b.catchRate ?? '—'} |\n`;
  md += `\n`;

  md += `### 种族值对比\n`;
  md += `| 能力 | ${a.name} | ${b.name} | 差值 | 优势 |\n|------|------|------|------|------|\n`;
  for (const r of cmp.stats) {
    md += `| ${r.label} | ${r.a} | ${r.b} | ${r.diff > 0 ? '+' : ''}${r.diff} | ${r.winner === 'a' ? a.name : r.winner === 'b' ? b.name : '平'} |\n`;
  }
  md += `| **总和** | **${cmp.totals.a}** | **${cmp.totals.b}** | **${cmp.totals.diff > 0 ? '+' : ''}${cmp.totals.diff}** | ${cmp.totals.winner === 'a' ? a.name : cmp.totals.winner === 'b' ? b.name : '平'} |\n\n`;

  md += `### 属性克制（实际伤害倍率）\n`;
  md += `| 方向 | 倍率 | 判定 |\n|------|------|------|\n`;
  md += `| ${a.name} → ${b.name} | ${ef.forward_multiplier}x | ${ef.forward_label} |\n`;
  md += `| ${b.name} → ${a.name} | ${ef.backward_multiplier}x | ${ef.backward_label} |\n\n`;

  if (ef.summary) md += `${ef.summary}\n\n`;

  md += `### 防御相性\n`;
  md += `| 侧 | 免疫 | 4倍弱点 | 2倍弱点 | 抵抗 |\n|------|------|------|------|------|\n`;
  const defRow = (s) => {
    const d = s.defence || {};
    const cn = (arr) => (arr && arr.length ? arr.map(dataset.typeCn).join('、') : '—');
    return `| ${s.name} | ${cn(d.immune)} | ${cn(d.quadWeak)} | ${cn(d.weak)} | ${cn([...(d.quadResist || []), ...(d.resist || [])])} |`;
  };
  md += defRow(a) + '\n' + defRow(b) + '\n\n';

  if (cmp.notes?.length) {
    md += `### 对战要点\n`;
    cmp.notes.forEach((n, i) => { md += `${i + 1}. ${n}\n`; });
    md += '\n';
  }

  md += `> 数据来源：本地图鉴（PokéAPI 镜像）。倍率为双属性乘积，未计入特性、招式威力与努力值。\n`;
  return md;
}

module.exports = { build, resolve, snapshot, toMarkdown, STAT_KEYS, STAT_LABELS };
