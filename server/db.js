const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'receipts.db');
const db = new DatabaseSync(DB_PATH);

// Initialize Tables
db.exec(`
  CREATE TABLE IF NOT EXISTS receipts (
    id TEXT PRIMARY KEY,
    date TEXT,
    merchant TEXT,
    items TEXT,
    quantity INTEGER DEFAULT 1,
    amount INTEGER DEFAULT 0,
    tax INTEGER DEFAULT 0,
    supply_amount INTEGER DEFAULT 0,
    payment_method TEXT DEFAULT '카드',
    code TEXT DEFAULT 'H04',
    code_label TEXT DEFAULT '간식 및 기타선물비',
    memo TEXT DEFAULT '',
    file_path TEXT,
    file_name TEXT,
    created_at TEXT
  );

  CREATE TABLE IF NOT EXISTS budget_items (
    year INTEGER NOT NULL,
    code TEXT NOT NULL,
    code_label TEXT,
    category TEXT,
    amount INTEGER DEFAULT 0,
    memo TEXT DEFAULT '',
    PRIMARY KEY (year, code)
  );

  CREATE TABLE IF NOT EXISTS income_records (
    id TEXT PRIMARY KEY,
    date TEXT,
    code TEXT DEFAULT 'A01',
    code_label TEXT DEFAULT '청구액(부서예산 청구)',
    donator TEXT DEFAULT '',
    item_name TEXT DEFAULT '',
    quantity INTEGER DEFAULT 1,
    amount INTEGER DEFAULT 0,
    is_in_kind INTEGER DEFAULT 0,
    memo TEXT DEFAULT '',
    created_at TEXT
  );

  CREATE TABLE IF NOT EXISTS bulletins (
    id TEXT PRIMARY KEY,
    bulletin_date TEXT NOT NULL,
    issue_no TEXT DEFAULT '',
    file_name TEXT DEFAULT '',
    sermon_title TEXT DEFAULT '',
    scripture TEXT DEFAULT '',
    preacher TEXT DEFAULT '',
    this_week_activity TEXT DEFAULT '',
    next_week_activity TEXT DEFAULT '',
    announcements TEXT DEFAULT '',
    memory_verse TEXT DEFAULT '',
    sunday_offering INTEGER DEFAULT 0,
    thanks_offering INTEGER DEFAULT 0,
    total_offering INTEGER DEFAULT 0,
    total_enrolled INTEGER DEFAULT 0,
    total_attendance INTEGER DEFAULT 0,
    total_score INTEGER DEFAULT 0,
    class_stats_json TEXT DEFAULT '[]',
    raw_text TEXT DEFAULT '',
    created_at TEXT
  );

  CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY,
    fiscal_year INTEGER NOT NULL,
    claim_date TEXT NOT NULL,
    receipt_date TEXT DEFAULT '',
    department_group TEXT DEFAULT '교육',
    department_name TEXT DEFAULT '유년',
    department_type TEXT DEFAULT '부',
    disbursement_officer TEXT DEFAULT '',
    bank_name TEXT DEFAULT '카카오',
    bank_account TEXT DEFAULT '',
    total_amount INTEGER DEFAULT 0,
    items_json TEXT DEFAULT '[]',
    status TEXT DEFAULT 'DRAFT',
    accountant_name TEXT DEFAULT '',
    accountant_approved_at TEXT DEFAULT '',
    accountant_signature TEXT DEFAULT '',
    director_name TEXT DEFAULT '',
    director_approved_at TEXT DEFAULT '',
    director_signature TEXT DEFAULT '',
    minister_name TEXT DEFAULT '',
    minister_approved_at TEXT DEFAULT '',
    minister_signature TEXT DEFAULT '',
    ledger_synced_at TEXT DEFAULT '',
    synced_income_id TEXT DEFAULT '',
    reject_reason TEXT DEFAULT '',
    memo TEXT DEFAULT '',
    created_at TEXT,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT DEFAULT '',
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS kakao_pending_receipts (
    id TEXT PRIMARY KEY,
    sender_key TEXT DEFAULT '',
    date TEXT,
    merchant TEXT,
    items TEXT,
    quantity INTEGER DEFAULT 1,
    amount INTEGER DEFAULT 0,
    tax INTEGER DEFAULT 0,
    supply_amount INTEGER DEFAULT 0,
    payment_method TEXT DEFAULT '카드',
    code TEXT DEFAULT 'H04',
    code_label TEXT DEFAULT '',
    memo TEXT DEFAULT '',
    file_path TEXT DEFAULT '',
    file_name TEXT DEFAULT '',
    status TEXT DEFAULT 'PENDING',
    created_at TEXT
  );
`);

// Safe migration for existing local SQLite databases
try { db.exec(`ALTER TABLE bulletins ADD COLUMN total_score INTEGER DEFAULT 0;`); } catch {}
try { db.exec(`ALTER TABLE bulletins ADD COLUMN class_stats_json TEXT DEFAULT '[]';`); } catch {}
try { db.exec(`ALTER TABLE claims ADD COLUMN accountant_signature TEXT DEFAULT '';`); } catch {}
try { db.exec(`ALTER TABLE claims ADD COLUMN director_signature TEXT DEFAULT '';`); } catch {}
try { db.exec(`ALTER TABLE claims ADD COLUMN minister_signature TEXT DEFAULT '';`); } catch {}
try { db.exec(`ALTER TABLE claims ADD COLUMN ledger_synced_at TEXT DEFAULT '';`); } catch {}
try { db.exec(`ALTER TABLE claims ADD COLUMN synced_income_id TEXT DEFAULT '';`); } catch {}

function getAllReceipts() {
  const query = db.prepare(`SELECT * FROM receipts ORDER BY date ASC, created_at ASC`);
  const rows = query.all();
  return rows.map(r => ({
    id: r.id,
    date: r.date || '',
    merchant: r.merchant || '',
    items: r.items || '',
    quantity: r.quantity || 1,
    amount: r.amount || 0,
    tax: r.tax || 0,
    supplyAmount: r.supply_amount || 0,
    paymentMethod: r.payment_method || '카드',
    code: r.code || 'H04',
    codeLabel: r.code_label || '',
    memo: r.memo || '',
    filePath: r.file_path || null,
    fileName: r.file_name || null,
    createdAt: r.created_at
  }));
}

function getReceiptById(id) {
  const query = db.prepare(`SELECT * FROM receipts WHERE id = ?`);
  const r = query.get(id);
  if (!r) return null;
  return {
    id: r.id,
    date: r.date || '',
    merchant: r.merchant || '',
    items: r.items || '',
    quantity: r.quantity || 1,
    amount: r.amount || 0,
    tax: r.tax || 0,
    supplyAmount: r.supply_amount || 0,
    paymentMethod: r.payment_method || '카드',
    code: r.code || 'H04',
    codeLabel: r.code_label || '',
    memo: r.memo || '',
    filePath: r.file_path || null,
    fileName: r.file_name || null,
    createdAt: r.created_at
  };
}

function insertReceipt(rec) {
  const insert = db.prepare(`
    INSERT INTO receipts (
      id, date, merchant, items, quantity, amount, tax, supply_amount,
      payment_method, code, code_label, memo, file_path, file_name, created_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
  `);
  insert.run(
    rec.id,
    rec.date || '',
    rec.merchant || '',
    rec.items || '',
    Number(rec.quantity) || 1,
    Number(rec.amount) || 0,
    Number(rec.tax) || 0,
    Number(rec.supplyAmount) || 0,
    rec.paymentMethod || '카드',
    rec.code || 'H04',
    rec.codeLabel || '',
    rec.memo || '',
    rec.filePath || null,
    rec.fileName || null,
    rec.createdAt || new Date().toISOString()
  );
  return getReceiptById(rec.id);
}

function updateReceipt(id, fields) {
  const existing = getReceiptById(id);
  if (!existing) return null;

  const merged = { ...existing, ...fields };
  const update = db.prepare(`
    UPDATE receipts SET
      date = ?,
      merchant = ?,
      items = ?,
      quantity = ?,
      amount = ?,
      tax = ?,
      supply_amount = ?,
      payment_method = ?,
      code = ?,
      code_label = ?,
      memo = ?,
      file_path = ?,
      file_name = ?
    WHERE id = ?
  `);
  update.run(
    merged.date || '',
    merged.merchant || '',
    merged.items || '',
    Number(merged.quantity) || 1,
    Number(merged.amount) || 0,
    Number(merged.tax) || 0,
    Number(merged.supplyAmount) || 0,
    merged.paymentMethod || '카드',
    merged.code || 'H04',
    merged.codeLabel || '',
    merged.memo || '',
    merged.filePath || null,
    merged.fileName || null,
    id
  );
  return getReceiptById(id);
}

function deleteReceipt(id) {
  const del = db.prepare(`DELETE FROM receipts WHERE id = ?`);
  del.run(id);
  return true;
}

function clearAllReceipts() {
  db.exec(`DELETE FROM receipts`);
  return true;
}

// ----------------------------------------------------
// 2. Budget Items Management
// ----------------------------------------------------
const { ALL_CHURCH_CODES, ALL_INCOME_CODES } = require('./church_rules');

function getAllBudgetRows() {
  return db.prepare(`SELECT * FROM budget_items ORDER BY year DESC, code ASC`).all();
}

function getBudgetItems(year) {
  const y = parseInt(year, 10) || new Date().getFullYear();
  const query = db.prepare(`SELECT * FROM budget_items WHERE year = ? ORDER BY code ASC`);
  let rows = query.all(y);

  // 해당 연도 예산 데이터가 아직 없으면 ALL_CHURCH_CODES 기반으로 기본 레코드 초기화 생성
  if (rows.length === 0) {
    const insertStmt = db.prepare(`
      INSERT INTO budget_items (year, code, code_label, category, amount, memo)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    
    // 2026년 기준 교회 공식 예산 (총 9,000,000원 - 26년 상반기 회계보고 Sheet1 기준)
    const default2026Budget = {
      'B01': 0, 'B02': 0, 'B03': 0, 'B04': 0,
      'C01': 400000, 'C02': 100000, 'C03': 550000, 'C04': 0,
      'D01': 100000, 'D02': 400000, 'D03': 1600000, 'D04': 500000, 'D05': 300000, 'D06': 100000, 'D07': 400000,
      'E01': 0, 'E02': 50000, 'E03': 50000, 'E04': 300000,
      'F01': 0, 'F02': 0, 'F03': 0, 'F04': 1800000,
      'G01': 160000, 'G02': 50000, 'G03': 40000, 'G04': 100000,
      'H01': 0, 'H02': 500000, 'H03': 100000, 'H04': 1300000,
      'S01': 0, 'Z01': 100000
    };

    ALL_CHURCH_CODES.forEach(item => {
      const defaultAmt = (y === 2026 && default2026Budget[item.code] !== undefined)
        ? default2026Budget[item.code]
        : 0;
      insertStmt.run(y, item.code, item.label, item.category, defaultAmt, '');
    });

    rows = query.all(y);
  }

  return rows.map(r => ({
    year: r.year,
    code: r.code,
    codeLabel: r.code_label || '',
    category: r.category || '',
    amount: Number(r.amount) || 0,
    memo: r.memo || ''
  }));
}

function saveBudgetItems(year, items) {
  const y = parseInt(year, 10) || new Date().getFullYear();
  const upsert = db.prepare(`
    INSERT INTO budget_items (year, code, code_label, category, amount, memo)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(year, code) DO UPDATE SET
      amount = excluded.amount,
      memo = excluded.memo,
      code_label = excluded.code_label,
      category = excluded.category
  `);

  items.forEach(item => {
    const amt = item.amount !== undefined ? item.amount : (item.budgetAmount !== undefined ? item.budgetAmount : item.proposedAmount);
    upsert.run(
      y,
      item.code,
      item.codeLabel || '',
      item.category || '',
      Number(amt) || 0,
      item.memo || ''
    );
  });

  return getBudgetItems(y);
}

function getBudgetSummary(year) {
  const y = parseInt(year, 10) || new Date().getFullYear();
  const budgetList = getBudgetItems(y);

  // 해당 연도 영수증 집행액 집계 (date가 YYYY-MM-DD 형식)
  const prefix = `${y}-%`;
  const expenseQuery = db.prepare(`
    SELECT code, SUM(amount) as total_spent, COUNT(*) as count
    FROM receipts
    WHERE date LIKE ?
    GROUP BY code
  `);
  const expenseRows = expenseQuery.all(prefix);
  const spentMap = {};
  expenseRows.forEach(r => {
    spentMap[r.code] = {
      spent: Number(r.total_spent) || 0,
      count: Number(r.count) || 0
    };
  });

  // 해당 연도 미반영 청구서(결재진행/승인) 가집행 금액 집계
  const pendingMap = {};
  try {
    const claimRows = db.prepare(`
      SELECT items_json FROM claims
      WHERE fiscal_year = ? AND status IN ('PENDING_ACCOUNTANT', 'PENDING_DIRECTOR', 'PENDING_MINISTER', 'APPROVED')
        AND (ledger_synced_at IS NULL OR ledger_synced_at = '')
    `).all(y);
    claimRows.forEach(cr => {
      let arr = [];
      try { arr = JSON.parse(cr.items_json || '[]'); } catch {}
      arr.forEach(it => {
        if (it && it.code) {
          pendingMap[it.code] = (pendingMap[it.code] || 0) + (Number(it.amount) || 0);
        }
      });
    });
  } catch {}

  let totalBudget = 0;
  let totalSpent = 0;
  let totalPendingClaims = 0;

  const items = budgetList.map(b => {
    const spentInfo = spentMap[b.code] || { spent: 0, count: 0 };
    const actualSpent = spentInfo.spent;
    const pendingClaimAmount = pendingMap[b.code] || 0;
    const remaining = b.amount - actualSpent;
    const burnRate = b.amount > 0 ? Math.round((actualSpent / b.amount) * 1000) / 10 : (actualSpent > 0 ? 100 : 0);

    totalBudget += b.amount;
    totalSpent += actualSpent;
    totalPendingClaims += pendingClaimAmount;

    return {
      year: b.year,
      code: b.code,
      codeLabel: b.codeLabel,
      category: b.category,
      budgetAmount: b.amount,
      actualSpent,
      pendingClaimAmount,
      remaining,
      burnRate,
      receiptCount: spentInfo.count,
      memo: b.memo
    };
  });

  const totalRemaining = totalBudget - totalSpent;
  const overallBurnRate = totalBudget > 0 ? Math.round((totalSpent / totalBudget) * 1000) / 10 : 0;

  return {
    year: y,
    totalBudget,
    totalSpent,
    totalPendingClaims,
    totalRemaining,
    overallBurnRate,
    items
  };
}

function simulateNextYearBudget(currentYear, growthRate = 0, customAdjustments = {}) {
  const curY = parseInt(currentYear, 10) || new Date().getFullYear();
  const nextY = curY + 1;
  const summary = getBudgetSummary(curY);
  const rate = Number(growthRate) || 0;

  let simulatedTotal = 0;
  let currentTotalBudget = 0;
  let currentTotalSpent = 0;

  const items = summary.items.map(item => {
    currentTotalBudget += item.budgetAmount;
    currentTotalSpent += item.actualSpent;

    let proposedAmount = item.budgetAmount;
    let memo = '';

    if (customAdjustments[item.code] !== undefined) {
      proposedAmount = Number(customAdjustments[item.code]) || 0;
      memo = '수동 조정';
    } else if (item.actualSpent > 0) {
      // 실집행액 기준 물가/인상률 반영하여 1,000원 단위 절상
      const raw = item.actualSpent * (1 + rate / 100);
      proposedAmount = Math.ceil(raw / 1000) * 1000;
      memo = `실집행(${item.actualSpent.toLocaleString()}원) + ${rate}%`;
    } else {
      proposedAmount = Math.ceil(item.budgetAmount * (1 + rate / 100) / 1000) * 1000;
      memo = rate !== 0 ? `기존예산 + ${rate}%` : '기존예산 유지';
    }

    const diff = proposedAmount - item.budgetAmount;
    const pctChange = item.budgetAmount > 0 ? Math.round((diff / item.budgetAmount) * 1000) / 10 : 0;
    simulatedTotal += proposedAmount;

    return {
      nextYear: nextY,
      code: item.code,
      codeLabel: item.codeLabel,
      category: item.category,
      currentBudget: item.budgetAmount,
      actualSpent: item.actualSpent,
      proposedAmount,
      diff,
      pctChange,
      memo
    };
  });

  return {
    currentYear: curY,
    nextYear: nextY,
    growthRate: rate,
    currentTotalBudget,
    currentTotalSpent,
    simulatedTotal,
    diffTotal: simulatedTotal - currentTotalBudget,
    items
  };
}

// ----------------------------------------------------
// 3. Income & Non-Monetary Sponsorship Management
// ----------------------------------------------------
function getAllIncome() {
  const query = db.prepare(`SELECT * FROM income_records ORDER BY date ASC, created_at ASC`);
  const rows = query.all();
  return rows.map(r => ({
    id: r.id,
    date: r.date || '',
    code: r.code || 'A01',
    codeLabel: r.code_label || '',
    donator: r.donator || '',
    itemName: r.item_name || '',
    quantity: Number(r.quantity) || 1,
    amount: Number(r.amount) || 0,
    isInKind: Number(r.is_in_kind) === 1,
    memo: r.memo || '',
    createdAt: r.created_at
  }));
}

function getIncomeById(id) {
  const query = db.prepare(`SELECT * FROM income_records WHERE id = ?`);
  const r = query.get(id);
  if (!r) return null;
  return {
    id: r.id,
    date: r.date || '',
    code: r.code || 'A01',
    codeLabel: r.code_label || '',
    donator: r.donator || '',
    itemName: r.item_name || '',
    quantity: Number(r.quantity) || 1,
    amount: Number(r.amount) || 0,
    isInKind: Number(r.is_in_kind) === 1,
    memo: r.memo || '',
    createdAt: r.created_at
  };
}

function insertIncome(rec) {
  const insert = db.prepare(`
    INSERT INTO income_records (
      id, date, code, code_label, donator, item_name, quantity, amount, is_in_kind, memo, created_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
  `);
  insert.run(
    rec.id,
    rec.date || '',
    rec.code || 'A01',
    rec.codeLabel || '',
    rec.donator || '',
    rec.itemName || '',
    Number(rec.quantity) || 1,
    Number(rec.amount) || 0,
    rec.isInKind ? 1 : 0,
    rec.memo || '',
    rec.createdAt || new Date().toISOString()
  );
  return getIncomeById(rec.id);
}

function updateIncome(id, fields) {
  const existing = getIncomeById(id);
  if (!existing) return null;

  const merged = { ...existing, ...fields };
  const update = db.prepare(`
    UPDATE income_records SET
      date = ?,
      code = ?,
      code_label = ?,
      donator = ?,
      item_name = ?,
      quantity = ?,
      amount = ?,
      is_in_kind = ?,
      memo = ?
    WHERE id = ?
  `);
  update.run(
    merged.date || '',
    merged.code || 'A01',
    merged.codeLabel || '',
    merged.donator || '',
    merged.itemName || '',
    Number(merged.quantity) || 1,
    Number(merged.amount) || 0,
    merged.isInKind ? 1 : 0,
    merged.memo || '',
    id
  );
  return getIncomeById(id);
}

function deleteIncome(id) {
  const del = db.prepare(`DELETE FROM income_records WHERE id = ?`);
  del.run(id);
  return true;
}

function getIncomeSummary(year) {
  const list = getAllIncome();
  const filtered = year ? list.filter(r => (r.date || '').startsWith(String(year))) : list;

  let cashTotal = 0;
  let inKindCount = 0;
  let inKindEstimatedTotal = 0;

  filtered.forEach(r => {
    if (r.isInKind) {
      inKindCount += (r.quantity || 1);
      inKindEstimatedTotal += (r.amount || 0);
    } else {
      cashTotal += (r.amount || 0);
    }
  });

  return {
    year: year || 'ALL',
    cashTotal,
    inKindCount,
    inKindEstimatedTotal,
    totalRecords: filtered.length,
    records: filtered
  };
}

// ----------------------------------------------------
// 4. Full DB Backup & Cross-PC Restore (JSON)
// ----------------------------------------------------
function exportDatabaseBackup() {
  return {
    app: 'Yoonikon Receipt Ledger',
    version: '2.0.0',
    exportedAt: new Date().toISOString(),
    receipts: getAllReceipts(),
    budgetItems: getAllBudgetRows(),
    incomeRecords: getAllIncome()
  };
}

function restoreDatabaseBackup(backup) {
  if (!backup || typeof backup !== 'object') {
    throw new Error('유효하지 않은 백업 데이터 형식입니다.');
  }

  // 1. Receipts 복원
  if (Array.isArray(backup.receipts)) {
    db.exec(`DELETE FROM receipts`);
    const insertRec = db.prepare(`
      INSERT INTO receipts (
        id, date, merchant, items, quantity, amount, tax, supply_amount,
        payment_method, code, code_label, memo, file_path, file_name, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    backup.receipts.forEach(r => {
      insertRec.run(
        r.id, r.date || '', r.merchant || '', r.items || '',
        Number(r.quantity) || 1, Number(r.amount) || 0, Number(r.tax) || 0, Number(r.supplyAmount) || 0,
        r.paymentMethod || '카드', r.code || 'H04', r.codeLabel || '', r.memo || '',
        r.filePath || null, r.fileName || null, r.createdAt || new Date().toISOString()
      );
    });
  }

  // 2. Budget Items 복원
  if (Array.isArray(backup.budgetItems)) {
    db.exec(`DELETE FROM budget_items`);
    const insertBudget = db.prepare(`
      INSERT INTO budget_items (year, code, code_label, category, amount, memo)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    backup.budgetItems.forEach(b => {
      insertBudget.run(
        b.year, b.code, b.code_label || b.codeLabel || '',
        b.category || '', Number(b.amount) || 0, b.memo || ''
      );
    });
  }

  // 3. Income Records 복원
  if (Array.isArray(backup.incomeRecords)) {
    db.exec(`DELETE FROM income_records`);
    const insertInc = db.prepare(`
      INSERT INTO income_records (
        id, date, code, code_label, donator, item_name, quantity, amount, is_in_kind, memo, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    backup.incomeRecords.forEach(i => {
      insertInc.run(
        i.id, i.date || '', i.code || 'A01', i.code_label || i.codeLabel || '',
        i.donator || '', i.item_name || i.itemName || '',
        Number(i.quantity) || 1, Number(i.amount) || 0,
        (i.is_in_kind === 1 || i.isInKind === true) ? 1 : 0,
        i.memo || '', i.created_at || i.createdAt || new Date().toISOString()
      );
    });
  }

  return {
    restoredReceipts: backup.receipts ? backup.receipts.length : 0,
    restoredBudget: backup.budgetItems ? backup.budgetItems.length : 0,
    restoredIncome: backup.incomeRecords ? backup.incomeRecords.length : 0
  };
}

// ----------------------------------------------------
// 5. Multi-Year Analytics & Audit Trends (Dynamic Multi-Year Analysis)
// ----------------------------------------------------
function getMultiYearAnalytics() {
  const { ALL_CHURCH_CODES, ALL_INCOME_CODES } = require('./church_rules');

  // Dynamically extract all recorded years across receipts, income, and budgets
  const distinctYearsRows = db.prepare(`
    SELECT DISTINCT CAST(SUBSTR(date, 1, 4) AS INTEGER) as y FROM receipts WHERE date IS NOT NULL AND length(date) >= 4
    UNION
    SELECT DISTINCT CAST(SUBSTR(date, 1, 4) AS INTEGER) as y FROM income_records WHERE date IS NOT NULL AND length(date) >= 4
    UNION
    SELECT DISTINCT year as y FROM budget_items WHERE year IS NOT NULL
    ORDER BY y ASC
  `).all();

  let years = distinctYearsRows.map(r => r.y).filter(y => y >= 2010 && y <= 2099);
  if (years.length === 0) {
    years = [2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026];
  }

  const currentYear = new Date().getFullYear();
  const latestYear = years[years.length - 1];
  const numYears = years.length;

  // 1. Annual summaries
  const annualSummaries = years.map(y => {
    const bSummary = getBudgetSummary(y);
    const incRow = db.prepare(`SELECT SUM(amount) as s FROM income_records WHERE date LIKE ? AND is_in_kind = 0`).get(`${y}-%`);
    const totalIncome = Number(incRow?.s) || 0;
    const balance = totalIncome - bSummary.totalSpent;
    return {
      year: y,
      budget: bSummary.totalBudget,
      spent: bSummary.totalSpent,
      income: totalIncome,
      balance,
      burnRate: bSummary.overallBurnRate
    };
  });

  // 2. Category multi-year trends (accumulated across all years)
  const categoryTrends = ALL_CHURCH_CODES.map(codeObj => {
    const yearlySpent = {};
    const yearlyBudget = {};
    let sumSpent = 0;
    let sumBudget = 0;
    let yearsWithExpense = 0;

    years.forEach(y => {
      const expRow = db.prepare(`SELECT SUM(amount) as s FROM receipts WHERE date LIKE ? AND code = ?`).get(`${y}-%`, codeObj.code);
      const bRow = db.prepare(`SELECT amount FROM budget_items WHERE year = ? AND code = ?`).get(y, codeObj.code);
      const spent = Number(expRow?.s) || 0;
      const bAmt = Number(bRow?.amount) || 0;

      yearlySpent[y] = spent;
      yearlyBudget[y] = bAmt;

      sumSpent += spent;
      sumBudget += bAmt;
      if (spent > 0) yearsWithExpense++;
    });

    const avgSpent = Math.round(sumSpent / numYears);
    const avgBudget = Math.round(sumBudget / numYears);
    const avgBurnRate = avgBudget > 0 ? Math.round((avgSpent / avgBudget) * 1000) / 10 : (avgSpent > 0 ? 100 : 0);

    return {
      code: codeObj.code,
      label: codeObj.label,
      category: codeObj.category,
      yearlySpent,
      yearlyBudget,
      totalSpent: sumSpent,
      avgSpent,
      avgBudget,
      avgBurnRate,
      yearsWithExpense
    };
  }).sort((a, b) => b.totalSpent - a.totalSpent);

  // 3. Monthly seasonality across all years
  const monthlySeasonality = Array.from({ length: 12 }, (_, i) => {
    const m = i + 1;
    const mStr = String(m).padStart(2, '0');
    let mTotal = 0;
    years.forEach(y => {
      const row = db.prepare(`SELECT SUM(amount) as s FROM receipts WHERE date LIKE ?`).get(`${y}-${mStr}-%`);
      mTotal += Number(row?.s) || 0;
    });
    return {
      month: m,
      monthLabel: `${m}월`,
      totalSpent: mTotal,
      avgSpent: Math.round(mTotal / numYears)
    };
  });

  // 4. Cumulative totals & Metrics
  const totalMultiYearSpent = annualSummaries.reduce((acc, a) => acc + a.spent, 0);
  const totalMultiYearIncome = annualSummaries.reduce((acc, a) => acc + a.income, 0);
  const totalMultiYearBudget = annualSummaries.reduce((acc, a) => acc + a.budget, 0);
  const avgAnnualSpent = Math.round(totalMultiYearSpent / numYears);
  const avgAnnualIncome = Math.round(totalMultiYearIncome / numYears);
  const avgBurnRate = Math.round((annualSummaries.reduce((acc, a) => acc + a.burnRate, 0) / numYears) * 10) / 10;

  return {
    years,
    numYears,
    startYear: years[0],
    endYear: latestYear,
    yearSpan: `${years[0]}~${latestYear}`,
    annualSummaries,
    categoryTrends,
    monthlySeasonality,
    metrics: {
      numYears,
      totalMultiYearSpent,
      totalMultiYearIncome,
      totalMultiYearBudget,
      // Backward compatibility keys
      total7YearsSpent: totalMultiYearSpent,
      total7YearsIncome: totalMultiYearIncome,
      total7YearsBudget: totalMultiYearBudget,
      avgAnnualSpent,
      avgAnnualIncome,
      avgBurnRate,
      topCategories: categoryTrends.slice(0, 5),
      peakMonths: [...monthlySeasonality].sort((a, b) => b.totalSpent - a.totalSpent).slice(0, 3)
    }
  };
}

module.exports = {
  db,
  getAllReceipts,
  getReceiptById,
  insertReceipt,
  updateReceipt,
  deleteReceipt,
  clearAllReceipts,
  // Budget
  getBudgetItems,
  saveBudgetItems,
  getBudgetSummary,
  simulateNextYearBudget,
  // Income
  getAllIncome,
  getIncomeById,
  insertIncome,
  updateIncome,
  deleteIncome,
  getIncomeSummary,
  // Backup / Restore
  exportDatabaseBackup,
  restoreDatabaseBackup,
  // Analytics
  getMultiYearAnalytics,
  // Claims & E-Approval
  getAllClaims,
  getClaimById,
  insertClaim,
  updateClaim,
  deleteClaim,
  getApprovalPins,
  getApprovalPinStatus,
  saveApprovalPins,
  verifySecret,
  getMasterCodes,
  saveMasterCodes,
  getMasterCodePassword,
  setMasterCodePassword,
  ensureClaimSignLinksTable,
  createClaimSignLink,
  getClaimSignLink,
  markClaimSignLinkUsed,
  getPendingKakaoReceipts,
  getPendingKakaoById,
  insertPendingKakaoReceipt,
  updatePendingKakaoStatus
};

function mapClaimRow(r) {
  if (!r) return null;
  let items = [];
  try { items = JSON.parse(r.items_json || '[]'); } catch {}
  return {
    id: r.id,
    fiscalYear: Number(r.fiscal_year) || new Date().getFullYear(),
    claimDate: r.claim_date || '',
    receiptDate: r.receipt_date || '',
    departmentGroup: r.department_group || '교육',
    departmentName: r.department_name || '유년',
    departmentType: r.department_type || '부',
    disbursementOfficer: r.disbursement_officer || '',
    bankName: r.bank_name || '',
    bankAccount: r.bank_account || '',
    totalAmount: Number(r.total_amount) || 0,
    items,
    status: r.status || 'DRAFT',
    accountantName: r.accountant_name || '',
    accountantApprovedAt: r.accountant_approved_at || '',
    accountantSignature: r.accountant_signature || '',
    directorName: r.director_name || '',
    directorApprovedAt: r.director_approved_at || '',
    directorSignature: r.director_signature || '',
    ministerName: r.minister_name || '',
    ministerApprovedAt: r.minister_approved_at || '',
    ministerSignature: r.minister_signature || '',
    ledgerSyncedAt: r.ledger_synced_at || '',
    syncedIncomeId: r.synced_income_id || '',
    rejectReason: r.reject_reason || '',
    memo: r.memo || '',
    createdAt: r.created_at || '',
    updatedAt: r.updated_at || ''
  };
}

function getAllClaims(year) {
  const rows = year
    ? db.prepare(`SELECT * FROM claims WHERE fiscal_year = ? ORDER BY claim_date DESC, created_at DESC`).all(Number(year))
    : db.prepare(`SELECT * FROM claims ORDER BY claim_date DESC, created_at DESC`).all();
  return rows.map(mapClaimRow);
}

function getClaimById(id) {
  const row = db.prepare(`SELECT * FROM claims WHERE id = ?`).get(id);
  return mapClaimRow(row);
}

function insertClaim(data) {
  const now = new Date().toISOString();
  const items = Array.isArray(data.items) ? data.items : [];
  const totalAmount = items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
  const claimDate = data.claimDate || now.split('T')[0];
  const fiscalYear = Number(data.fiscalYear) || Number(String(claimDate).slice(0, 4)) || new Date().getFullYear();
  const id = data.id || `clm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  db.prepare(`
    INSERT INTO claims (
      id, fiscal_year, claim_date, receipt_date, department_group, department_name, department_type,
      disbursement_officer, bank_name, bank_account, total_amount, items_json, status,
      accountant_name, accountant_approved_at, accountant_signature,
      director_name, director_approved_at, director_signature,
      minister_name, minister_approved_at, minister_signature,
      ledger_synced_at, synced_income_id,
      reject_reason, memo, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, fiscalYear, claimDate, data.receiptDate || '',
    data.departmentGroup || '교육', data.departmentName || '유년', data.departmentType || '부',
    data.disbursementOfficer || '', data.bankName || '', data.bankAccount || '',
    totalAmount, JSON.stringify(items), data.status || 'DRAFT',
    data.accountantName || '', data.accountantApprovedAt || '', data.accountantSignature || '',
    data.directorName || '', data.directorApprovedAt || '', data.directorSignature || '',
    data.ministerName || '', data.ministerApprovedAt || '', data.ministerSignature || '',
    data.ledgerSyncedAt || '', data.syncedIncomeId || '',
    data.rejectReason || '', data.memo || '', now, now
  );
  return getClaimById(id);
}

function updateClaim(id, updates) {
  const existing = getClaimById(id);
  if (!existing) return null;
  const merged = { ...existing, ...updates };
  const items = Array.isArray(merged.items) ? merged.items : [];
  const totalAmount = items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
  const now = new Date().toISOString();

  db.prepare(`
    UPDATE claims SET
      fiscal_year = ?, claim_date = ?, receipt_date = ?,
      department_group = ?, department_name = ?, department_type = ?,
      disbursement_officer = ?, bank_name = ?, bank_account = ?,
      total_amount = ?, items_json = ?, status = ?,
      accountant_name = ?, accountant_approved_at = ?, accountant_signature = ?,
      director_name = ?, director_approved_at = ?, director_signature = ?,
      minister_name = ?, minister_approved_at = ?, minister_signature = ?,
      ledger_synced_at = ?, synced_income_id = ?,
      reject_reason = ?, memo = ?, updated_at = ?
    WHERE id = ?
  `).run(
    Number(merged.fiscalYear) || existing.fiscalYear,
    merged.claimDate || existing.claimDate,
    merged.receiptDate || '',
    merged.departmentGroup || '교육',
    merged.departmentName || '유년',
    merged.departmentType || '부',
    merged.disbursementOfficer || '',
    merged.bankName || '',
    merged.bankAccount || '',
    totalAmount,
    JSON.stringify(items),
    merged.status || 'DRAFT',
    merged.accountantName || '',
    merged.accountantApprovedAt || '',
    merged.accountantSignature || '',
    merged.directorName || '',
    merged.directorApprovedAt || '',
    merged.directorSignature || '',
    merged.ministerName || '',
    merged.ministerApprovedAt || '',
    merged.ministerSignature || '',
    merged.ledgerSyncedAt || '',
    merged.syncedIncomeId || '',
    merged.rejectReason || '',
    merged.memo || '',
    now,
    id
  );
  return getClaimById(id);
}

function deleteClaim(id) {
  db.prepare(`DELETE FROM claims WHERE id = ?`).run(id);
}

function getApprovalPins() {
  try {
    const row = db.prepare(`SELECT value FROM app_settings WHERE key = 'approval_pins'`).get();
    if (row && row.value) {
      const parsed = JSON.parse(row.value);
      return {
        accountantPin: String(parsed.accountantPin || ''),
        directorPin: String(parsed.directorPin || ''),
        ministerPin: String(parsed.ministerPin || '')
      };
    }
  } catch {}
  return { accountantPin: '', directorPin: '', ministerPin: '' };
}

function getApprovalPinStatus() {
  const pins = getApprovalPins();
  return {
    accountantSet: Boolean(pins.accountantPin),
    directorSet: Boolean(pins.directorPin),
    ministerSet: Boolean(pins.ministerPin)
  };
}

function hashSecret(plain) {
  const s = String(plain || '').trim();
  if (!s) return '';
  if (s.startsWith('sha256$')) return s;
  const salt = crypto.randomBytes(12).toString('hex');
  const digest = crypto.createHash('sha256').update(`${salt}:${s}`).digest('hex');
  return `sha256$${salt}$${digest}`;
}

function verifySecret(plain, stored) {
  const s = String(plain || '').trim();
  const st = String(stored || '');
  if (!st) return false;
  if (st.startsWith('sha256$')) {
    const parts = st.split('$');
    if (parts.length !== 3) return false;
    const digest = crypto.createHash('sha256').update(`${parts[1]}:${s}`).digest('hex');
    const a = Buffer.from(digest, 'hex');
    const b = Buffer.from(parts[2], 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  return s === st;
}

function saveApprovalPins(patch = {}) {
  const current = getApprovalPins();
  const next = {
    accountantPin: patch.accountantPin !== undefined ? hashSecret(patch.accountantPin) : current.accountantPin,
    directorPin: patch.directorPin !== undefined ? hashSecret(patch.directorPin) : current.directorPin,
    ministerPin: patch.ministerPin !== undefined ? hashSecret(patch.ministerPin) : current.ministerPin
  };
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO app_settings (key, value, updated_at) VALUES ('approval_pins', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(JSON.stringify(next), now);
  return {
    accountantSet: Boolean(next.accountantPin),
    directorSet: Boolean(next.directorPin),
    ministerSet: Boolean(next.ministerPin)
  };
}

function getMasterCodes(defaultExpense = [], defaultIncome = [], defaultDepts = [{ group: '교육', name: '유년', detail: '유년부 기본' }]) {
  try {
    const row = db.prepare(`SELECT value FROM app_settings WHERE key = 'master_codes'`).get();
    if (row && row.value) {
      const parsed = JSON.parse(row.value);
      return {
        expenseCodes: Array.isArray(parsed.expenseCodes) && parsed.expenseCodes.length > 0 ? parsed.expenseCodes : defaultExpense,
        incomeCodes: Array.isArray(parsed.incomeCodes) && parsed.incomeCodes.length > 0 ? parsed.incomeCodes : defaultIncome,
        departments: Array.isArray(parsed.departments) && parsed.departments.length > 0 ? parsed.departments : defaultDepts
      };
    }
  } catch {}
  return { expenseCodes: defaultExpense, incomeCodes: defaultIncome, departments: defaultDepts };
}

function saveMasterCodes(expenseCodes, incomeCodes, departments = [{ group: '교육', name: '유년', detail: '유년부 기본' }]) {
  const now = new Date().toISOString();
  const payload = { expenseCodes, incomeCodes, departments };
  db.prepare(`
    INSERT INTO app_settings (key, value, updated_at) VALUES ('master_codes', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(JSON.stringify(payload), now);
  return payload;
}

function getMasterCodePassword() {
  try {
    const row = db.prepare(`SELECT value FROM app_settings WHERE key = 'master_code_password'`).get();
    return row && row.value ? String(row.value) : '';
  } catch {
    return '';
  }
}

function setMasterCodePassword(pw) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO app_settings (key, value, updated_at) VALUES ('master_code_password', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(hashSecret(pw), now);
}

function mapKakaoPendingRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    senderKey: r.sender_key || '',
    date: r.date || '',
    merchant: r.merchant || '',
    items: r.items || '',
    quantity: Number(r.quantity) || 1,
    amount: Number(r.amount) || 0,
    tax: Number(r.tax) || 0,
    supplyAmount: Number(r.supply_amount) || 0,
    paymentMethod: r.payment_method || '카드',
    code: r.code || 'H04',
    codeLabel: r.code_label || '',
    memo: r.memo || '',
    filePath: r.file_path || '',
    fileName: r.file_name || '',
    status: r.status || 'PENDING',
    createdAt: r.created_at || ''
  };
}

function getPendingKakaoReceipts() {
  const rows = db.prepare(`SELECT * FROM kakao_pending_receipts WHERE status = 'PENDING' ORDER BY created_at DESC`).all();
  return rows.map(mapKakaoPendingRow);
}

function getPendingKakaoById(id) {
  return mapKakaoPendingRow(db.prepare(`SELECT * FROM kakao_pending_receipts WHERE id = ?`).get(id));
}

function insertPendingKakaoReceipt(data) {
  const id = data.id || `kko_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const now = data.createdAt || new Date().toISOString();
  db.prepare(`
    INSERT INTO kakao_pending_receipts
    (id, sender_key, date, merchant, items, quantity, amount, tax, supply_amount, payment_method, code, code_label, memo, file_path, file_name, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
  `).run(
    id, data.senderKey || '', data.date || now.split('T')[0], data.merchant || '', data.items || '',
    Number(data.quantity) || 1, Number(data.amount) || 0, Number(data.tax) || 0, Number(data.supplyAmount) || 0,
    data.paymentMethod || '카드', data.code || 'H04', data.codeLabel || '', data.memo || '',
    data.filePath || '', data.fileName || '', now
  );
  return getPendingKakaoById(id);
}

function updatePendingKakaoStatus(id, status) {
  db.prepare(`UPDATE kakao_pending_receipts SET status = ? WHERE id = ?`).run(status, id);
  return getPendingKakaoById(id);
}

function ensureClaimSignLinksTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS claim_sign_links (
      token TEXT PRIMARY KEY,
      claim_id TEXT NOT NULL,
      role TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT DEFAULT '',
      created_at TEXT NOT NULL
    )
  `);
}

function createClaimSignLink(claimId, role, ttlHours = 72) {
  ensureClaimSignLinksTable();
  const token = require('crypto').randomBytes(16).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlHours * 3600 * 1000).toISOString();
  const createdAt = now.toISOString();
  db.prepare(`
    INSERT INTO claim_sign_links (token, claim_id, role, expires_at, used_at, created_at)
    VALUES (?, ?, ?, ?, '', ?)
  `).run(token, String(claimId), String(role), expiresAt, createdAt);
  return { token, claimId: String(claimId), role: String(role), expiresAt, usedAt: '', createdAt };
}

function getClaimSignLink(token) {
  ensureClaimSignLinksTable();
  const row = db.prepare(`SELECT * FROM claim_sign_links WHERE token = ?`).get(String(token || '').trim());
  if (!row) return null;
  return {
    token: row.token,
    claimId: row.claim_id,
    role: row.role,
    expiresAt: row.expires_at,
    usedAt: row.used_at || '',
    createdAt: row.created_at
  };
}

function markClaimSignLinkUsed(token) {
  ensureClaimSignLinksTable();
  const now = new Date().toISOString();
  db.prepare(`UPDATE claim_sign_links SET used_at = ? WHERE token = ?`).run(now, String(token || '').trim());
  return now;
}
