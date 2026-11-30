// One-off analysis of the PokemonCards train.csv (TheFusion21/PokemonCards).
const fs = require('fs');

const file = process.argv[2] || '/tmp/train.csv';
const txt = fs.readFileSync(file, 'utf8');

function parseCSV(t) {
  const rows = [];
  let row = [], cur = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"') {
        if (t[i + 1] === '"') { cur += '"'; i++; }
        else q = false;
      } else cur += c;
    } else {
      if (c === '"') q = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += c;
    }
  }
  if (cur.length || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

const rows = parseCSV(txt);
const header = rows[0];
console.log('header:', header);
const data = rows.slice(1).filter((r) => r.length >= 6);
console.log('data rows:', data.length);

const names = new Set();
const sets = new Set();
const byName = new Map();
let emptyHp = 0;
for (const r of data) {
  names.add(r[3]);
  sets.add(r[5]);
  if (!r[4] || r[4] === '') emptyHp++;
  if (!byName.has(r[3])) byName.set(r[3], []);
  byName.get(r[3]).push(r);
}
console.log('unique names:', names.size);
console.log('unique sets:', sets.size);
console.log('empty hp:', emptyHp);
console.log('sample names:', [...names].slice(0, 30).join(', '));
console.log('sample image_url:', data[0][1]);
console.log('sample row:', JSON.stringify(data[0]));

// How many cards per name (top multi-card names)
const counts = [...byName.entries()].map(([n, v]) => [n, v.length]).sort((a, b) => b[1] - a[1]);
console.log('\ntop 20 names by card count:');
for (const [n, c] of counts.slice(0, 20)) console.log(`  ${n}: ${c}`);
console.log('names with 1 card:', counts.filter(([, c]) => c === 1).length);
console.log('names with >=5 cards:', counts.filter(([, c]) => c >= 5).length);

// image_url domain distribution
const domains = new Map();
for (const r of data) {
  let u = r[1] || '';
  u = u.replace(/^https?:\/\//, '');
  const dom = u.split('/')[0];
  domains.set(dom, (domains.get(dom) || 0) + 1);
}
console.log('\nimage_url domains:', [...domains.entries()]);
