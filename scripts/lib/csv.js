/**
 * Minimal RFC-4180 CSV reader (no npm dependencies).
 *
 * Handles:
 *   - quoted fields containing commas, newlines and escaped quotes ("")
 *   - CRLF / LF / lone CR line endings
 *   - a UTF-8 BOM at the start of the stream
 *
 * Usage:
 *   const { readTable, readSource } = require('./lib/csv');
 *   const rows = readTable('data/raw/pokemon.csv');   // → array of objects
 */

const fs = require('fs');

/** Parse raw CSV text into an array of string arrays. */
function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];

    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += c;
      }
      continue;
    }

    if (c === '"') { inQuotes = true; fieldStarted = true; continue; }
    if (c === ',') { row.push(field); field = ''; fieldStarted = false; continue; }
    if (c === '\n' || c === '\r') {
      // Treat CRLF as a single break
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = ''; fieldStarted = false;
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      continue;
    }
    field += c;
    fieldStarted = true;
  }

  if (fieldStarted || field !== '' || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

/** Read a CSV file and return rows as objects keyed by the header row. */
function readTable(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const raw = parseCsv(text);
  if (raw.length === 0) return [];
  const header = raw[0].map((h) => h.trim());
  const out = [];
  for (let i = 1; i < raw.length; i++) {
    const r = raw[i];
    if (r.length === 1 && r[0] === '') continue;
    const obj = {};
    for (let j = 0; j < header.length; j++) obj[header[j]] = r[j] === undefined ? '' : r[j];
    out.push(obj);
  }
  return out;
}

/** Read a two-column "id,local_language_id,name" style table into a lookup. */
function indexBy(rows, keyField) {
  const map = new Map();
  for (const r of rows) {
    const k = r[keyField];
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}

module.exports = { parseCsv, readTable, indexBy };
