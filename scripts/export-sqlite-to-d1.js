/**
 * Export local SQLite database (data/receipts.db) to Cloudflare D1 SQL migration file.
 * Usage: node scripts/export-sqlite-to-d1.js
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const dbPath = path.join(__dirname, '..', 'data', 'receipts.db');
const outPath = path.join(__dirname, '..', 'migrations', '0002_seed_local_data.sql');

if (!fs.existsSync(dbPath)) {
  console.error('Local database not found at:', dbPath);
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
const esc = (v) => {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  return `'${String(v).replace(/'/g, "''")}'`;
};

const lines = ['-- Exported from local data/receipts.db for Cloudflare D1'];

const receipts = db.prepare('SELECT * FROM receipts').all();
for (const r of receipts) {
  lines.push(
    `INSERT OR REPLACE INTO receipts (id, date, merchant, items, quantity, amount, tax, supply_amount, payment_method, code, code_label, memo, file_path, file_name, created_at) VALUES (${[
      r.id, r.date, r.merchant, r.items, r.quantity ?? 1, r.amount ?? 0, r.tax ?? 0, r.supply_amount ?? 0,
      r.payment_method ?? '카드', r.code ?? 'H04', r.code_label ?? '', r.memo ?? '', r.file_path ?? '', r.file_name ?? '', r.created_at ?? ''
    ].map(esc).join(', ')});`
  );
}

const budgets = db.prepare('SELECT * FROM budget_items').all();
for (const b of budgets) {
  lines.push(
    `INSERT OR REPLACE INTO budget_items (year, code, code_label, category, amount, memo) VALUES (${[
      b.year, b.code, b.code_label ?? '', b.category ?? '', b.amount ?? 0, b.memo ?? ''
    ].map(esc).join(', ')});`
  );
}

const incomes = db.prepare('SELECT * FROM income_records').all();
for (const inc of incomes) {
  lines.push(
    `INSERT OR REPLACE INTO income_records (id, date, code, code_label, donator, item_name, quantity, amount, is_in_kind, memo, created_at) VALUES (${[
      inc.id, inc.date, inc.code ?? 'A01', inc.code_label ?? '', inc.donator ?? '', inc.item_name ?? '',
      inc.quantity ?? 1, inc.amount ?? 0, inc.is_in_kind ?? 0, inc.memo ?? '', inc.created_at ?? ''
    ].map(esc).join(', ')});`
  );
}

fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
console.log(`Exported ${receipts.length} receipts, ${budgets.length} budgets, ${incomes.length} incomes -> ${outPath}`);
