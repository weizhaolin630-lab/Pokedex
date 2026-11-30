/**
 * Module 12: Pinyin index
 *
 * Chinese players routinely type a Pokémon's name in pinyin — full
 * ("miaowazhongzi"), initials ("mwzz") or a mix ("皮kaqiu").
 * This module turns the hanzi dictionary produced by scripts/buildDataset.js
 * into searchable keys so those queries resolve.
 *
 * Dictionary: data/pokemon/pinyin.json — hanzi → toneless pinyin, filtered to
 * the characters the corpus actually uses (source: mozillazg/pinyin-data).
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');

let _dict = null;
let _index = null;      // { full: Map<pinyin, Set<name>>, initials: Map<ini, Set<name>> }

function loadDict() {
  if (_dict) return _dict;
  const file = path.join(config.server.dataDir, 'pokemon', 'pinyin.json');
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    _dict = doc.dict || {};
  } catch (err) {
    console.warn('[Pinyin] dictionary unavailable:', err.message);
    _dict = {};
  }
  return _dict;
}

const isHan = (c) => /[\u4e00-\u9fff]/.test(c);

/** Full toneless pinyin of a string. Unknown hanzi are dropped. */
function toPinyin(text) {
  const d = loadDict();
  let out = '';
  for (const c of String(text || '')) {
    if (d[c]) out += d[c];
    else if (/[a-z0-9]/i.test(c)) out += c.toLowerCase();
  }
  return out;
}

/** Initial letters only (声母缩写): 妙蛙种子 → mwzz */
function toInitials(text) {
  const d = loadDict();
  let out = '';
  for (const c of String(text || '')) {
    if (d[c]) out += d[c][0];
    else if (/[a-z0-9]/i.test(c)) out += c.toLowerCase();
  }
  return out;
}

/**
 * Build pinyin → Pokémon lookup tables.
 * @param {Array} index dataset index
 */
function buildIndex(index) {
  if (_index) return _index;
  const full = new Map();
  const initials = new Map();

  const add = (map, key, name) => {
    if (!key || key.length < 2) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(name);
  };

  for (const p of index) {
    const surfaces = new Set([p.name, ...(p.aliases || [])]);
    for (const s of surfaces) {
      if (!isHan(s[0])) continue;               // only hanzi surfaces
      const f = toPinyin(s);
      if (f) add(full, f, p.name);
      const ini = toInitials(s);
      if (ini && ini.length >= 3) add(initials, ini, p.name);
    }
    // Traditional name as well (港台拼音输入习惯同样适用)
    if (p.twName) {
      const f = toPinyin(p.twName);
      if (f) add(full, f, p.name);
    }
  }

  _index = { full, initials };
  return _index;
}

/**
 * Look a query up as pinyin.
 * @returns {Array<{name:string, kind:'full'|'initials', exact:boolean}>}
 */
function lookup(query, index) {
  const idx = buildIndex(index);
  const q = String(query || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (q.length < 2) return [];

  const out = [];
  const push = (name, kind, exact) => {
    if (!out.some((o) => o.name === name)) out.push({ name, kind, exact });
  };

  // exact full pinyin / initials
  if (idx.full.has(q)) for (const n of idx.full.get(q)) push(n, 'full', true);
  if (idx.initials.has(q)) for (const n of idx.initials.get(q)) push(n, 'initials', true);

  // prefix match (typing "miaowa" should find 妙蛙*)
  if (q.length >= 3) {
    for (const [key, names] of idx.full) {
      if (key !== q && key.startsWith(q)) for (const n of names) push(n, 'full', false);
    }
    for (const [key, names] of idx.initials) {
      if (key !== q && key.startsWith(q)) for (const n of names) push(n, 'initials', false);
    }
  }

  return out;
}

function getInfo() {
  const d = loadDict();
  return {
    dictionary_chars: Object.keys(d).length,
    indexed: _index
      ? { full: _index.full.size, initials: _index.initials.size }
      : null,
  };
}

module.exports = { toPinyin, toInitials, buildIndex, lookup, getInfo, loadDict };
