const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const ExcelJS = require('exceljs');
const { PDFDocument, rgb } = require('pdf-lib');
const { generateChurchLedgerExcel, generateChurchAuditPptx, generateClaimExcel } = require('./church_exporter');
const { ALL_CHURCH_CODES, ALL_INCOME_CODES, DEFAULT_DEPARTMENTS, inferChurchCode } = require('./church_rules');
const {
  getAllReceipts,
  getReceiptById,
  insertReceipt,
  updateReceipt,
  deleteReceipt,
  clearAllReceipts,
  getBudgetItems,
  saveBudgetItems,
  getBudgetSummary,
  simulateNextYearBudget,
  getAllIncome,
  getIncomeById,
  insertIncome,
  updateIncome,
  deleteIncome,
  getIncomeSummary,
  exportDatabaseBackup,
  restoreDatabaseBackup,
  getMultiYearAnalytics,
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
  createClaimSignLink,
  getClaimSignLink,
  markClaimSignLinkUsed,
  getPendingKakaoReceipts,
  getPendingKakaoById,
  insertPendingKakaoReceipt,
  updatePendingKakaoStatus
} = require('./db');

const app = express();
const PORT = process.env.PORT || 3980;

function isPastYear(val) {
  if (val === null || val === undefined || val === '') return false;
  const m = String(val).match(/\d{4}/);
  return m ? Number(m[0]) < new Date().getFullYear() : false;
}

function pastYearForbidden(res, label = '지난 연도') {
  return res.status(403).json({
    success: false,
    error: `${label} 데이터는 읽기 전용입니다. (현재 연도 ${new Date().getFullYear()}년 이상만 수정 가능)`
  });
}

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
// Disable aggressive browser caching for instant UI reload
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
});
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));

// Multer Storage Configuration
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(__dirname, '..', 'uploads');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const safeName = Date.now() + '-' + Buffer.from(file.originalname, 'latin1').toString('utf8').replace(/\s+/g, '_');
    cb(null, safeName);
  }
});
const upload = multer({ storage });

// In-memory application configuration (Ollama host, model, etc.)
let appConfig = {
  ollamaHost: 'https://mac-macbookpro.tailb1c684.ts.net',
  model: 'gemma4:latest',
  systemPrompt: `You are an expert receipt OCR parsing assistant.
Analyze the provided receipt/invoice image and extract information strictly in JSON format without markdown code fences.
Output schema:
{
  "date": "YYYY-MM-DD",
  "merchant": "상호명 또는 공급자명",
  "amount": 0,
  "tax": 0,
  "supplyAmount": 0,
  "paymentMethod": "카드/현금/계좌이체 등",
  "items": "구입 품목 요약",
  "memo": "추가 참고사항"
}
Rules:
- date must be formatted as YYYY-MM-DD. If year is missing, assume current year.
- amount, tax, supplyAmount must be numbers without commas or currency symbols.
- If uncertain about any field, leave empty string or 0, do not invent values.`
};

// 1. Configuration Endpoints
app.get('/api/config', (req, res) => {
  res.json(appConfig);
});

app.post('/api/config', (req, res) => {
  appConfig = { ...appConfig, ...req.body };
  res.json({ success: true, config: appConfig });
});

// Ollama Connection Test & Model List
app.get('/api/ollama/status', async (req, res) => {
  try {
    const https = require('https');
    const agent = new https.Agent({ rejectUnauthorized: false });
    const response = await axios.get(`${appConfig.ollamaHost}/api/tags`, {
      timeout: 5000,
      httpsAgent: agent
    });
    res.json({
      connected: true,
      host: appConfig.ollamaHost,
      activeModel: appConfig.model,
      models: response.data.models || []
    });
  } catch (error) {
    res.json({
      connected: false,
      host: appConfig.ollamaHost,
      activeModel: appConfig.model,
      error: error.message,
      hint: 'Ollama 호스트 연결 상태를 확인하세요'
    });
  }
});

// 2. Receipt Upload & Parse Endpoint
app.post('/api/receipts/parse', upload.single('receipt'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: '영수증 파일이 업로드되지 않았습니다.' });
    }

    const filePath = req.file.path;
    const fileExt = path.extname(req.file.originalname).toLowerCase();
    const fileBuffer = fs.readFileSync(filePath);
    const base64Data = fileBuffer.toString('base64');

    // Call Ollama Generate API with base64 image
    let extracted = {
      date: new Date().toISOString().split('T')[0],
      merchant: path.basename(req.file.originalname, fileExt),
      amount: 0,
      tax: 0,
      supplyAmount: 0,
      paymentMethod: '카드',
      items: '',
      memo: ''
    };

    try {
      const https = require('https');
      const agent = new https.Agent({ rejectUnauthorized: false });
      const ollamaRes = await axios.post(`${appConfig.ollamaHost}/api/generate`, {
        model: appConfig.model,
        prompt: `${appConfig.systemPrompt}\n\nParse this receipt and return only the JSON:`,
        images: [base64Data],
        stream: false,
        format: 'json'
      }, {
        timeout: 90000,
        httpsAgent: agent
      });

      if (ollamaRes.data && ollamaRes.data.response) {
        const text = ollamaRes.data.response.trim();
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          extracted = { ...extracted, ...parsed };
        }
      }
    } catch (ollamaErr) {
      console.warn('Ollama 호출 실패 혹은 미구동 상태, 기본값 반환:', ollamaErr.message);
      extracted.memo = `(Ollama 파싱 대기: ${ollamaErr.message})`;
    }

    // 계정 코드 자동 추천 할당
    const inferred = inferChurchCode(extracted.merchant, extracted.items, extracted.memo);
    extracted.code = inferred.code;
    extracted.codeLabel = inferred.label;
    extracted.quantity = extracted.quantity || 1;

    // SQLite DB에 즉시 영구 저장
    const savedRecord = insertReceipt({
      id: req.file.filename,
      filePath: `/uploads/${req.file.filename}`,
      fileName: req.file.originalname,
      ...extracted
    });

    res.json({
      success: true,
      file: {
        id: req.file.filename,
        originalName: req.file.originalname,
        path: `/uploads/${req.file.filename}`,
        size: req.file.size
      },
      data: savedRecord
    });
  } catch (error) {
    console.error('영수증 처리 에러:', error);
    res.status(500).json({ error: error.message });
  }
});

// 2-1. Receipts Database Endpoints (SQLite Persistence)
app.get('/api/receipts', (req, res) => {
  try {
    const year = req.query.year;
    const list = getAllReceipts();
    const filtered = year && /^\d{4}$/.test(year)
      ? list.filter((r) => (r.date || '').startsWith(`${year}-`))
      : list;
    res.json(filtered);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/receipts/manual', (req, res) => {
  try {
    const targetDate = req.body.date || new Date().toISOString().split('T')[0];
    if (isPastYear(targetDate)) return pastYearForbidden(res, `${targetDate.slice(0, 4)}년`);
    const newId = `rec_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const inferred = inferChurchCode(req.body.merchant, req.body.items, req.body.memo);
    const item = insertReceipt({
      id: newId,
      date: req.body.date || new Date().toISOString().split('T')[0],
      merchant: req.body.merchant || '',
      items: req.body.items || '',
      quantity: Number(req.body.quantity) || 1,
      amount: Number(req.body.amount) || 0,
      tax: Number(req.body.tax) || 0,
      supplyAmount: Number(req.body.supplyAmount) || 0,
      paymentMethod: req.body.paymentMethod || '카드',
      code: req.body.code || inferred.code,
      codeLabel: req.body.codeLabel || inferred.label,
      memo: req.body.memo || '',
      filePath: req.body.filePath || null,
      fileName: req.body.fileName || null
    });
    res.json({ success: true, record: item });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/receipts/:id', (req, res) => {
  try {
    const existing = getReceiptById(req.params.id);
    if ((existing && isPastYear(existing.date)) || isPastYear(req.body?.date)) {
      return pastYearForbidden(res);
    }
    const updated = updateReceipt(req.params.id, req.body);
    if (!updated) return res.status(404).json({ error: '영수증을 찾을 수 없습니다.' });
    res.json({ success: true, record: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/receipts/:id', (req, res) => {
  try {
    const existing = getReceiptById(req.params.id);
    if (existing && isPastYear(existing.date)) {
      return pastYearForbidden(res);
    }
    deleteReceipt(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/receipts/clear', (req, res) => {
  try {
    clearAllReceipts();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2-2. Church Code Master, Shared Fiscal Years & Real-time Recommendation
app.get('/api/years', (req, res) => {
  try {
    const { db } = require('./db');
    const curY = new Date().getFullYear();
    const rows = db.prepare(`
      SELECT DISTINCT CAST(SUBSTR(date, 1, 4) AS INTEGER) AS y FROM receipts WHERE date IS NOT NULL AND length(date) >= 4
      UNION
      SELECT DISTINCT year AS y FROM budget_items WHERE year IS NOT NULL
      UNION
      SELECT DISTINCT CAST(SUBSTR(date, 1, 4) AS INTEGER) AS y FROM income_records WHERE date IS NOT NULL AND length(date) >= 4
      UNION
      SELECT DISTINCT CAST(SUBSTR(bulletin_date, 1, 4) AS INTEGER) AS y FROM bulletins WHERE bulletin_date IS NOT NULL AND length(bulletin_date) >= 4
      ORDER BY y DESC
    `).all();
    const set = new Set([curY]);
    for (const r of rows) {
      const y = parseInt(r.y, 10);
      if (y >= 2000 && y <= 2099) set.add(y);
    }
    const years = Array.from(set).sort((a, b) => b - a);
    res.json({ years, latestYear: years[0] || curY });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/church/codes', (req, res) => {
  const { expenseCodes } = getMasterCodes(ALL_CHURCH_CODES, ALL_INCOME_CODES, DEFAULT_DEPARTMENTS);
  res.json(expenseCodes);
});

app.get('/api/church/income-codes', (req, res) => {
  const { incomeCodes } = getMasterCodes(ALL_CHURCH_CODES, ALL_INCOME_CODES, DEFAULT_DEPARTMENTS);
  res.json(incomeCodes);
});

app.get('/api/church/departments', (req, res) => {
  const { departments } = getMasterCodes(ALL_CHURCH_CODES, ALL_INCOME_CODES, DEFAULT_DEPARTMENTS);
  res.json(departments);
});

app.get('/api/church/master/status', (req, res) => {
  res.json({ success: true, passwordSet: Boolean(getMasterCodePassword()) });
});

const authFailMap = new Map();
function checkPinRateLimit(req, scope) {
  const ip = req.ip || req.headers['x-forwarded-for'] || 'local';
  const key = `${scope}:${ip}`;
  const now = Date.now();
  const entry = authFailMap.get(key);
  if (entry && entry.blockedUntil > now) {
    return Math.ceil((entry.blockedUntil - now) / 1000);
  }
  return 0;
}
function recordPinFailure(req, scope) {
  const ip = req.ip || req.headers['x-forwarded-for'] || 'local';
  const key = `${scope}:${ip}`;
  const now = Date.now();
  const entry = authFailMap.get(key) || { count: 0, blockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= 5) {
    entry.blockedUntil = now + 60_000;
    entry.count = 0;
  }
  authFailMap.set(key, entry);
}
function clearPinFailures(req, scope) {
  const ip = req.ip || req.headers['x-forwarded-for'] || 'local';
  authFailMap.delete(`${scope}:${ip}`);
}

app.post('/api/church/master/verify', (req, res) => {
  const waitSec = checkPinRateLimit(req, 'master');
  if (waitSec > 0) return res.status(429).json({ success: false, error: `비밀번호 오입력 제한: ${waitSec}초 후 다시 시도하세요.` });
  const pw = String(req.body?.password || '').trim();
  const stored = getMasterCodePassword();
  if (!stored) {
    if (!req.body?.setup || pw.length < 4) {
      return res.status(400).json({ success: false, error: '최초 설정 시 4자리 이상 비밀번호를 입력해주세요.' });
    }
    setMasterCodePassword(pw);
  } else if (!verifySecret(pw, stored)) {
    recordPinFailure(req, 'master');
    return res.status(403).json({ success: false, error: '마스터 코드 비밀번호가 일치하지 않습니다.' });
  }
  clearPinFailures(req, 'master');
  const codes = getMasterCodes(ALL_CHURCH_CODES, ALL_INCOME_CODES, DEFAULT_DEPARTMENTS);
  res.json({ success: true, ...codes });
});

app.post('/api/church/master/codes', (req, res) => {
  const waitSec = checkPinRateLimit(req, 'master');
  if (waitSec > 0) return res.status(429).json({ success: false, error: `비밀번호 오입력 제한: ${waitSec}초 후 다시 시도하세요.` });
  const pw = String(req.body?.password || '').trim();
  const stored = getMasterCodePassword();
  if (!stored || !verifySecret(pw, stored)) {
    recordPinFailure(req, 'master');
    return res.status(403).json({ success: false, error: '마스터 코드 비밀번호가 일치하지 않습니다.' });
  }
  clearPinFailures(req, 'master');
  const cleanList = (arr) => (Array.isArray(arr) ? arr : [])
    .map(c => ({
      code: String(c.code || '').trim().toUpperCase(),
      category: String(c.category || '').trim() || '기타',
      label: String(c.label || '').trim(),
      detail: String(c.detail || '').trim()
    }))
    .filter(c => c.code && c.label);
  const cleanDepts = (arr) => (Array.isArray(arr) ? arr : [])
    .map(d => ({
      group: String(d.group || '').trim(),
      name: String(d.name || '').trim().replace(/부$/, ''),
      detail: String(d.detail || '').trim()
    }))
    .filter(d => d.group && d.name);

  const expenseCodes = cleanList(req.body?.expenseCodes);
  const incomeCodes = cleanList(req.body?.incomeCodes);
  const existing = getMasterCodes(ALL_CHURCH_CODES, ALL_INCOME_CODES, DEFAULT_DEPARTMENTS);
  const departments = Array.isArray(req.body?.departments) ? cleanDepts(req.body.departments) : existing.departments;
  if (expenseCodes.length === 0 || incomeCodes.length === 0 || departments.length === 0) {
    return res.status(400).json({ success: false, error: '지출·수입 코드 및 사역원/부서는 각각 최소 1개 이상 필요합니다.' });
  }
  const saved = saveMasterCodes(expenseCodes, incomeCodes, departments);
  const newPw = String(req.body?.newPassword || '').trim();
  if (newPw) {
    if (newPw.length < 4) return res.status(400).json({ success: false, error: '새 비밀번호는 4자리 이상이어야 합니다.' });
    setMasterCodePassword(newPw);
  }
  res.json({ success: true, ...saved });
});

app.post('/api/church/recommend-code', (req, res) => {
  const { merchant, items, memo } = req.body;
  const result = inferChurchCode(merchant, items, memo);
  res.json(result);
});

// 2-3. Annual Budget Management Endpoints
app.post('/api/budget/apply-plan', (req, res) => {
  try {
    const { year, items } = req.body;
    if (!year || !Array.isArray(items)) {
      return res.status(400).json({ error: 'year와 items 배열이 필요합니다.' });
    }
    if (isPastYear(year)) return pastYearForbidden(res, `${year}년`);
    const normalized = items.map(i => ({
      code: i.code,
      codeLabel: i.codeLabel,
      category: i.category,
      amount: i.amount !== undefined ? i.amount : (i.proposedAmount || 0),
      memo: i.memo || ''
    }));
    const saved = saveBudgetItems(year, normalized);
    res.json({ success: true, year, items: saved });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/budget/simulate/:year', (req, res) => {
  try {
    const growthRate = parseFloat(req.query.growthRate) || 0;
    const simulation = simulateNextYearBudget(req.params.year, growthRate);
    res.json(simulation);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/budget/:year', (req, res) => {
  try {
    const summary = getBudgetSummary(req.params.year);
    res.json(summary);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/budget/:year', (req, res) => {
  try {
    const year = parseInt(req.params.year, 10) || new Date().getFullYear();
    if (isPastYear(year)) return pastYearForbidden(res, `${year}년`);
    const { items } = req.body;
    if (!Array.isArray(items)) {
      return res.status(400).json({ error: 'items 배열이 필요합니다.' });
    }
    const saved = saveBudgetItems(req.params.year, items);
    res.json({ success: true, items: saved });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2-3-1. Budget Excel Export & Import Endpoints
app.get('/api/budget/:year/export-excel', async (req, res) => {
  try {
    const year = parseInt(req.params.year, 10) || new Date().getFullYear();
    const summary = getBudgetSummary(year);

    const workbook = new ExcelJS.Workbook();
    const ws = workbook.addWorksheet(`${year}년도_예산`);

    // Title
    ws.mergeCells('A1:H1');
    const titleCell = ws.getCell('A1');
    titleCell.value = `${year}년도 교회 유년부 연간 예산 배정표`;
    titleCell.font = { name: '맑은 고딕', size: 14, bold: true, color: { argb: 'FF004A3D' } };
    titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
    ws.getRow(1).height = 30;

    // Subtitle
    ws.mergeCells('A2:H2');
    const subCell = ws.getCell('A2');
    subCell.value = `총 예산: ${summary.totalBudget.toLocaleString()}원 | 실집행액: ${summary.totalSpent.toLocaleString()}원 | 잔여예산: ${summary.totalRemaining.toLocaleString()}원 (집행률 ${summary.overallBurnRate}%)`;
    subCell.font = { name: '맑은 고딕', size: 10, color: { argb: 'FF45403C' } };
    subCell.alignment = { horizontal: 'center', vertical: 'middle' };
    ws.getRow(2).height = 20;

    // Headers
    const headers = ['과목코드', '과목명', '분류', '배정예산(원)', '실집행액(원)', '잔여액(원)', '소진율(%)', '비고'];
    const headerRow = ws.getRow(4);
    headers.forEach((h, idx) => {
      const cell = headerRow.getCell(idx + 1);
      cell.value = h;
      cell.font = { name: '맑은 고딕', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF005B4B' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });
    headerRow.height = 24;

    let rowIdx = 5;
    summary.items.forEach(item => {
      const row = ws.getRow(rowIdx++);
      row.getCell(1).value = item.code;
      row.getCell(2).value = item.codeLabel;
      row.getCell(3).value = item.category;
      row.getCell(4).value = item.budgetAmount;
      row.getCell(5).value = item.actualSpent;
      row.getCell(6).value = item.remaining;
      row.getCell(7).value = `${item.burnRate}%`;
      row.getCell(8).value = item.memo || '';

      row.getCell(1).alignment = { horizontal: 'center' };
      row.getCell(3).alignment = { horizontal: 'center' };
      row.getCell(4).alignment = { horizontal: 'right' };
      row.getCell(5).alignment = { horizontal: 'right' };
      row.getCell(6).alignment = { horizontal: 'right' };
      row.getCell(7).alignment = { horizontal: 'center' };

      row.getCell(4).numFmt = '#,##0';
      row.getCell(5).numFmt = '#,##0';
      row.getCell(6).numFmt = '#,##0';

      for (let c = 1; c <= 8; c++) {
        row.getCell(c).border = {
          top: { style: 'thin', color: { argb: 'FFD5CEC5' } },
          left: { style: 'thin', color: { argb: 'FFD5CEC5' } },
          bottom: { style: 'thin', color: { argb: 'FFD5CEC5' } },
          right: { style: 'thin', color: { argb: 'FFD5CEC5' } }
        };
      }
    });

    ws.getColumn(1).width = 12;
    ws.getColumn(2).width = 24;
    ws.getColumn(3).width = 16;
    ws.getColumn(4).width = 18;
    ws.getColumn(5).width = 16;
    ws.getColumn(6).width = 16;
    ws.getColumn(7).width = 14;
    ws.getColumn(8).width = 24;

    const fileName = `${year}년도_유년부_예산배정표_${Date.now()}.xlsx`;
    const exportPath = path.join(__dirname, '..', 'uploads', fileName);
    await workbook.xlsx.writeFile(exportPath);
    res.download(exportPath, fileName);
  } catch (err) {
    console.error('예산 엑셀 내보내기 실패:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/budget/:year/import-excel', upload.single('budgetFile'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: '업로드된 엑셀 파일이 없습니다.' });
    }

    const year = parseInt(req.params.year, 10) || new Date().getFullYear();
    if (isPastYear(year)) return pastYearForbidden(res, `${year}년`);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(req.file.path);
    const ws = workbook.worksheets[0];
    if (!ws) return res.status(400).json({ error: '유효한 워크시트가 없습니다.' });

    // 헤더 행 탐색
    let headerRowIdx = 1;
    let codeCol = 1;
    let amountCol = 4;
    let memoCol = 8;

    for (let r = 1; r <= 10; r++) {
      const row = ws.getRow(r);
      let foundCode = false;
      row.eachCell((cell, col) => {
        const val = String(cell.value || '').trim();
        if (val.includes('코드')) { codeCol = col; foundCode = true; }
        if (val.includes('예산') || val.includes('금액')) amountCol = col;
        if (val.includes('비고') || val.includes('메모')) memoCol = col;
      });
      if (foundCode) {
        headerRowIdx = r;
        break;
      }
    }

    const itemsToSave = [];
    for (let r = headerRowIdx + 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const rawCode = String(row.getCell(codeCol).value || '').trim();
      if (!rawCode) continue;

      // Extract code like B01, H04, etc.
      const match = rawCode.match(/[A-Z]\d{2}/i);
      if (!match) continue;
      const code = match[0].toUpperCase();

      const rawAmount = row.getCell(amountCol).value;
      let amount = 0;
      if (typeof rawAmount === 'number') amount = rawAmount;
      else if (typeof rawAmount === 'string') amount = parseInt(rawAmount.replace(/[^0-9]/g, ''), 10) || 0;
      else if (rawAmount && typeof rawAmount === 'object' && rawAmount.result !== undefined) {
        amount = Number(rawAmount.result) || 0;
      }

      const memo = String(row.getCell(memoCol).value || '').trim();

      const foundMeta = ALL_CHURCH_CODES.find(c => c.code === code);
      itemsToSave.push({
        code,
        codeLabel: foundMeta ? foundMeta.label : '',
        category: foundMeta ? foundMeta.category : '',
        amount,
        memo
      });
    }

    if (itemsToSave.length === 0) {
      return res.status(400).json({ error: '엑셀 파일에서 유효한 회계 과목코드(B01, H04 등)를 찾을 수 없습니다.' });
    }

    const saved = saveBudgetItems(year, itemsToSave);
    res.json({ success: true, count: itemsToSave.length, year, items: saved });
  } catch (err) {
    console.error('예산 엑셀 가져오기 실패:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/budget/simulate/:year/export-excel', async (req, res) => {
  try {
    const curYear = parseInt(req.params.year, 10) || new Date().getFullYear();
    const rate = parseFloat(req.query.growthRate) || 0;
    const sim = simulateNextYearBudget(curYear, rate);

    const workbook = new ExcelJS.Workbook();
    const ws = workbook.addWorksheet(`${sim.nextYear}년도_예산기획안`);

    // Title
    ws.mergeCells('A1:I1');
    const titleCell = ws.getCell('A1');
    titleCell.value = `${sim.nextYear}년도 교회 유년부 예산안 기획 보고서 (${curYear}년 실집행 기반)`;
    titleCell.font = { name: '맑은 고딕', size: 14, bold: true, color: { argb: 'FF9B6E1F' } };
    titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
    ws.getRow(1).height = 30;

    // Subtitle
    ws.mergeCells('A2:I2');
    const subCell = ws.getCell('A2');
    const diffSign = sim.diffTotal >= 0 ? `+${sim.diffTotal.toLocaleString()}` : sim.diffTotal.toLocaleString();
    subCell.value = `올해총예산: ${sim.currentTotalBudget.toLocaleString()}원 | 올해실집행: ${sim.currentTotalSpent.toLocaleString()}원 | 차년도제안: ${sim.simulatedTotal.toLocaleString()}원 (증감: ${diffSign}원, 적용증감률 ${sim.growthRate}%)`;
    subCell.font = { name: '맑은 고딕', size: 10, color: { argb: 'FF45403C' } };
    subCell.alignment = { horizontal: 'center', vertical: 'middle' };
    ws.getRow(2).height = 20;

    // Headers
    const headers = ['코드', '과목명', '분류', '올해예산(원)', '올해실집행액(원)', '차년도제안예산(원)', '증감액(원)', '증감률(%)', '산출근거/비고'];
    const headerRow = ws.getRow(4);
    headers.forEach((h, idx) => {
      const cell = headerRow.getCell(idx + 1);
      cell.value = h;
      cell.font = { name: '맑은 고딕', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC58F2C' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });
    headerRow.height = 24;

    let rowIdx = 5;
    sim.items.forEach(item => {
      const row = ws.getRow(rowIdx++);
      row.getCell(1).value = item.code;
      row.getCell(2).value = item.codeLabel;
      row.getCell(3).value = item.category;
      row.getCell(4).value = item.currentBudget;
      row.getCell(5).value = item.actualSpent;
      row.getCell(6).value = item.proposedAmount;
      row.getCell(7).value = item.diff;
      row.getCell(8).value = `${item.pctChange > 0 ? '+' : ''}${item.pctChange}%`;
      row.getCell(9).value = item.memo || '';

      row.getCell(1).alignment = { horizontal: 'center' };
      row.getCell(3).alignment = { horizontal: 'center' };
      row.getCell(4).alignment = { horizontal: 'right' };
      row.getCell(5).alignment = { horizontal: 'right' };
      row.getCell(6).alignment = { horizontal: 'right' };
      row.getCell(7).alignment = { horizontal: 'right' };
      row.getCell(8).alignment = { horizontal: 'center' };

      row.getCell(4).numFmt = '#,##0';
      row.getCell(5).numFmt = '#,##0';
      row.getCell(6).numFmt = '#,##0';
      row.getCell(7).numFmt = '#,##0';

      for (let c = 1; c <= 9; c++) {
        row.getCell(c).border = {
          top: { style: 'thin', color: { argb: 'FFD5CEC5' } },
          left: { style: 'thin', color: { argb: 'FFD5CEC5' } },
          bottom: { style: 'thin', color: { argb: 'FFD5CEC5' } },
          right: { style: 'thin', color: { argb: 'FFD5CEC5' } }
        };
      }
    });

    ws.getColumn(1).width = 10;
    ws.getColumn(2).width = 24;
    ws.getColumn(3).width = 16;
    ws.getColumn(4).width = 16;
    ws.getColumn(5).width = 16;
    ws.getColumn(6).width = 18;
    ws.getColumn(7).width = 16;
    ws.getColumn(8).width = 12;
    ws.getColumn(9).width = 28;

    const fileName = `${sim.nextYear}년도_유년부_예산기획안_${Date.now()}.xlsx`;
    const exportPath = path.join(__dirname, '..', 'uploads', fileName);
    await workbook.xlsx.writeFile(exportPath);
    res.download(exportPath, fileName);
  } catch (err) {
    console.error('예산기획안 엑셀 내보내기 실패:', err);
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// Multi-Year Analytics & Audit Reports (다개년 통계 및 감사결산 대조)
// ----------------------------------------------------
app.get('/api/analytics/multi-year', (req, res) => {
  try {
    const data = getMultiYearAnalytics();
    res.json(data);
  } catch (err) {
    console.error('다개년 통계 분석 조회 실패:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/analytics/multi-year/export-excel', async (req, res) => {
  try {
    const analytics = getMultiYearAnalytics();
    const workbook = new ExcelJS.Workbook();
    const years = analytics.years;
    const numYears = analytics.numYears;
    const yearSpan = analytics.yearSpan;
    const latestYear = analytics.endYear;

    // Sheet 1: Dynamic Multi-Year Category Audit Comparison (과목별 다개년 결산 대조표)
    const ws1 = workbook.addWorksheet('다개년_과목별_결산대조표');
    
    // Total columns: 3 (코드, 분류, 과목명) + years.length * 2 (각 연도 예산, 실집행) + 2 (다개년 연평균, 최근연도 예산)
    const totalCols = 3 + years.length * 2 + 2;
    
    // Title
    ws1.mergeCells(1, 1, 1, totalCols);
    const tCell = ws1.getCell(1, 1);
    tCell.value = `교회 유년부 ${numYears}개년(${yearSpan}) 회계 결산 및 실집행 비교 대조표 (감사/보고용)`;
    tCell.font = { name: '맑은 고딕', size: 14, bold: true, color: { argb: 'FF004D40' } };
    tCell.alignment = { horizontal: 'center', vertical: 'middle' };
    ws1.getRow(1).height = 32;

    ws1.mergeCells(2, 1, 2, totalCols);
    const stCell = ws1.getCell(2, 1);
    stCell.value = `${numYears}개년 총 지출: ${analytics.metrics.totalMultiYearSpent.toLocaleString()}원 | 연평균 지출: ${analytics.metrics.avgAnnualSpent.toLocaleString()}원 | 평균 집행률: ${analytics.metrics.avgBurnRate}% | 최근(${latestYear}년) 본예산: ${(analytics.annualSummaries.find(a => a.year === latestYear)?.budget || 0).toLocaleString()}원`;
    stCell.font = { name: '맑은 고딕', size: 10, color: { argb: 'FF45403C' } };
    stCell.alignment = { horizontal: 'center', vertical: 'middle' };
    ws1.getRow(2).height = 20;

    // Header structure
    // Row 4: Merged year headers
    // Row 5: Sub-headers (예산, 실집행)
    const h1 = ws1.getRow(4);
    const h2 = ws1.getRow(5);
    h1.height = 20;
    h2.height = 22;

    ws1.mergeCells('A4:A5'); ws1.getCell('A4').value = '코드';
    ws1.mergeCells('B4:B5'); ws1.getCell('B4').value = '분류';
    ws1.mergeCells('C4:C5'); ws1.getCell('C4').value = '과목명';

    let col = 4;
    years.forEach(y => {
      const c1 = col;
      const c2 = col + 1;
      ws1.mergeCells(4, c1, 4, c2);
      const yearCell = ws1.getCell(4, c1);
      yearCell.value = `${y}년도`;
      yearCell.font = { name: '맑은 고딕', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      yearCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF005A4E' } };
      yearCell.alignment = { horizontal: 'center', vertical: 'middle' };

      const bCell = ws1.getCell(5, c1);
      bCell.value = '예산';
      bCell.font = { name: '맑은 고딕', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
      bCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0D7668' } };
      bCell.alignment = { horizontal: 'center', vertical: 'middle' };

      const sCell = ws1.getCell(5, c2);
      sCell.value = '실집행';
      sCell.font = { name: '맑은 고딕', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
      sCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF148C7B' } };
      sCell.alignment = { horizontal: 'center', vertical: 'middle' };

      col += 2;
    });

    const avgCol = col;
    const latestCol = col + 1;
    ws1.mergeCells(4, avgCol, 5, avgCol);
    ws1.getCell(4, avgCol).value = `${numYears}개년 연평균실집행`;
    ws1.mergeCells(4, latestCol, 5, latestCol);
    ws1.getCell(4, latestCol).value = `${latestYear}년 예산`;

    [1, 2, 3, avgCol, latestCol].forEach(c => {
      const cell = ws1.getCell(4, c);
      cell.font = { name: '맑은 고딕', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF004D40' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    });

    // Populate Category rows
    let rowNum = 6;
    analytics.categoryTrends.forEach(item => {
      const row = ws1.getRow(rowNum++);
      row.getCell(1).value = item.code;
      row.getCell(2).value = item.category;
      row.getCell(3).value = item.label;

      let c = 4;
      years.forEach(y => {
        row.getCell(c).value = item.yearlyBudget[y] || 0;
        row.getCell(c).numFmt = '#,##0';
        row.getCell(c + 1).value = item.yearlySpent[y] || 0;
        row.getCell(c + 1).numFmt = '#,##0';
        c += 2;
      });

      row.getCell(avgCol).value = item.avgSpent;
      row.getCell(avgCol).numFmt = '#,##0';
      row.getCell(avgCol).font = { bold: true, color: { argb: 'FFB45309' } };

      row.getCell(latestCol).value = item.yearlyBudget[latestYear] || 0;
      row.getCell(latestCol).numFmt = '#,##0';
      row.getCell(latestCol).font = { bold: true, color: { argb: 'FF047857' } };

      for (let i = 1; i <= totalCols; i++) {
        row.getCell(i).border = {
          top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
          right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
        };
      }
    });

    ws1.getColumn(1).width = 8;
    ws1.getColumn(2).width = 16;
    ws1.getColumn(3).width = 24;
    for (let c = 4; c < avgCol; c++) ws1.getColumn(c).width = 13;
    ws1.getColumn(avgCol).width = 18;
    ws1.getColumn(latestCol).width = 18;

    // Sheet 2: Annual Summary Matrix (연도별 결산 총괄)
    const ws2 = workbook.addWorksheet('연도별_결산총괄');
    ws2.addRow(['연도', '예산총액(원)', '실지출총액(원)', '수입총액(원)', '결산잔액(원)', '예산집행률(%)', '비고']);
    ws2.getRow(1).font = { name: '맑은 고딕', bold: true, color: { argb: 'FFFFFFFF' } };
    ws2.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF004D40' } };
    ws2.getRow(1).height = 24;

    const currentActualYear = new Date().getFullYear();
    analytics.annualSummaries.forEach(a => {
      const isCurrentOngoing = a.year >= currentActualYear;
      const r = ws2.addRow([
        `${a.year}년`,
        a.budget,
        a.spent,
        a.income,
        a.balance,
        `${a.burnRate}%`,
        isCurrentOngoing ? '당해년도 진행중' : '결산완료'
      ]);
      r.getCell(2).numFmt = '#,##0';
      r.getCell(3).numFmt = '#,##0';
      r.getCell(4).numFmt = '#,##0';
      r.getCell(5).numFmt = '#,##0';
    });

    for (let c = 1; c <= 7; c++) ws2.getColumn(c).width = 18;

    // Sheet 3: Monthly Seasonality (월별 지출 계절성 분석)
    const ws3 = workbook.addWorksheet('월별_지출패턴_분석');
    ws3.addRow(['월', `${numYears}개년 누적 지출액(원)`, '월평균 지출액(원)', '연간 지출 비중(%)', '집중 행사/특이사항']);
    ws3.getRow(1).font = { name: '맑은 고딕', bold: true, color: { argb: 'FFFFFFFF' } };
    ws3.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF004D40' } };
    ws3.getRow(1).height = 24;

    const totalSpentMetric = analytics.metrics.totalMultiYearSpent || 1;
    analytics.monthlySeasonality.forEach(m => {
      const pct = Math.round((m.totalSpent / totalSpentMetric) * 1000) / 10;
      let note = '-';
      if (m.month === 12) note = '성탄절, 연말결산, 연말시상 피크';
      else if (m.month === 6) note = '상반기 달란트잔치, 여름성경학교 준비 피크';
      else if (m.month === 7) note = '여름성경학교 집중 지출';
      else if (m.month === 11) note = '추수감사절, 하반기 달란트잔치';
      else if (m.month === 4 || m.month === 5) note = '어린이주일, 부활절, 야외예배';

      const r = ws3.addRow([
        m.monthLabel,
        m.totalSpent,
        m.avgSpent,
        `${pct}%`,
        note
      ]);
      r.getCell(2).numFmt = '#,##0';
      r.getCell(3).numFmt = '#,##0';
    });

    for (let c = 1; c <= 5; c++) ws3.getColumn(c).width = 22;

    const fileName = `유년부_다개년_회계결산_비교대조표_${Date.now()}.xlsx`;
    const exportPath = path.join(__dirname, '..', 'uploads', fileName);
    await workbook.xlsx.writeFile(exportPath);
    res.download(exportPath, fileName);
  } catch (err) {
    console.error('다개년 회계 결산 대조표 엑셀 생성 실패:', err);
    res.status(500).json({ error: err.message });
  }
});

// 2-4. Income & Sponsorship/Donation Management Endpoints
app.get('/api/income', (req, res) => {
  try {
    const summary = getIncomeSummary(req.query.year);
    res.json(summary);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/income', (req, res) => {
  try {
    const targetDate = req.body.date || new Date().toISOString().split('T')[0];
    if (isPastYear(targetDate)) return pastYearForbidden(res, `${targetDate.slice(0, 4)}년`);
    const newId = `inc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const created = insertIncome({
      id: newId,
      date: req.body.date || new Date().toISOString().split('T')[0],
      code: req.body.code || 'A01',
      codeLabel: req.body.codeLabel || '',
      donator: req.body.donator || '',
      itemName: req.body.itemName || '',
      quantity: Number(req.body.quantity) || 1,
      amount: Number(req.body.amount) || 0,
      isInKind: req.body.isInKind === true || req.body.isInKind === 1 || req.body.isInKind === 'true',
      memo: req.body.memo || ''
    });
    res.json({ success: true, record: created });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/income/:id', (req, res) => {
  try {
    const existing = getIncomeById(req.params.id);
    if ((existing && isPastYear(existing.date)) || isPastYear(req.body?.date)) {
      return pastYearForbidden(res);
    }
    const updated = updateIncome(req.params.id, req.body);
    if (!updated) return res.status(404).json({ error: '수입/찬조 내역을 찾을 수 없습니다.' });
    res.json({ success: true, record: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/income/:id', (req, res) => {
  try {
    const existing = getIncomeById(req.params.id);
    if (existing && isPastYear(existing.date)) {
      return pastYearForbidden(res);
    }
    deleteIncome(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2-5. Cross-PC Full Database Backup & Restore Endpoints (JSON)
app.get('/api/backup', (req, res) => {
  try {
    const backup = exportDatabaseBackup();
    const filename = `receipt-ledger-backup-${new Date().toISOString().split('T')[0]}.json`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/json');
    res.send(JSON.stringify(backup, null, 2));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/restore', (req, res) => {
  try {
    const result = restoreDatabaseBackup(req.body);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Excel Template Analysis Endpoint
app.post('/api/template/analyze', upload.single('template'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: '엑셀 템플릿 파일이 필요합니다.' });
    }

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(req.file.path);
    const worksheet = workbook.worksheets[0];

    if (!worksheet) {
      return res.status(400).json({ error: '엑셀 워크시트를 찾을 수 없습니다.' });
    }

    // Detect header row (first row with multiple text columns)
    let headerRowIndex = 1;
    let headers = [];

    worksheet.eachRow((row, rowNumber) => {
      if (headers.length === 0) {
        const rowValues = [];
        row.eachCell((cell, colNumber) => {
          if (cell.value) {
            rowValues.push({
              colIndex: colNumber,
              colLetter: worksheet.getColumn(colNumber).letter,
              title: String(cell.value).trim()
            });
          }
        });
        if (rowValues.length >= 2) {
          headerRowIndex = rowNumber;
          headers = rowValues;
        }
      }
    });

    res.json({
      success: true,
      templateId: req.file.filename,
      sheetName: worksheet.name,
      headerRowIndex,
      headers
    });
  } catch (error) {
    console.error('템플릿 분석 에러:', error);
    res.status(500).json({ error: error.message });
  }
});

// 4. Export Populated Excel
app.post('/api/export/excel', async (req, res) => {
  try {
    const { templateId, mappings, records } = req.body;
    // records: [{ date, merchant, amount, tax, supplyAmount, paymentMethod, items, memo }]
    // mappings: { [excelColIndex]: receiptFieldKey }

    let workbook = new ExcelJS.Workbook();
    let worksheet;
    let startRow = 2;

    if (templateId) {
      const templatePath = path.join(__dirname, '..', 'uploads', templateId);
      if (fs.existsSync(templatePath)) {
        await workbook.xlsx.readFile(templatePath);
        worksheet = workbook.worksheets[0];
        // find header row again to append data after it
        startRow = 2;
      }
    }

    if (!worksheet) {
      // Default standard accounting ledger format
      worksheet = workbook.addWorksheet('회계장부_영수증내역');
      worksheet.columns = [
        { header: '일자', key: 'date', width: 14 },
        { header: '거래처/상호', key: 'merchant', width: 22 },
        { header: '품목/적요', key: 'items', width: 28 },
        { header: '결제수단', key: 'paymentMethod', width: 12 },
        { header: '공급가액', key: 'supplyAmount', width: 15 },
        { header: '부가세', key: 'tax', width: 12 },
        { header: '합계금액', key: 'amount', width: 16 },
        { header: '비고', key: 'memo', width: 20 },
      ];
      // Header styling
      const headRow = worksheet.getRow(1);
      headRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      headRow.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FF005B4B' } // YDS/BDS Brand Pine Teal
      };
      headRow.alignment = { vertical: 'middle', horizontal: 'center' };
    }

    // Sort records by date ascending
    const sortedRecords = [...(records || [])].sort((a, b) => (a.date || '').localeCompare(b.date || ''));

    if (templateId && mappings) {
      // Custom template insertion
      // Find the last row of template header
      let targetRowIndex = 2;
      worksheet.eachRow((row, rowNumber) => {
        targetRowIndex = Math.max(targetRowIndex, rowNumber + 1);
      });

      sortedRecords.forEach(rec => {
        const row = worksheet.getRow(targetRowIndex++);
        Object.entries(mappings).forEach(([colIdx, fieldKey]) => {
          if (fieldKey && rec[fieldKey] !== undefined) {
            let val = rec[fieldKey];
            if (['amount', 'tax', 'supplyAmount'].includes(fieldKey)) {
              val = Number(val) || 0;
            }
            row.getCell(Number(colIdx)).value = val;
          }
        });
        row.commit();
      });
    } else {
      // Standard sheet insertion
      sortedRecords.forEach(rec => {
        worksheet.addRow({
          date: rec.date,
          merchant: rec.merchant,
          items: rec.items,
          paymentMethod: rec.paymentMethod,
          supplyAmount: Number(rec.supplyAmount) || Math.round((Number(rec.amount) || 0) / 1.1),
          tax: Number(rec.tax) || Math.round((Number(rec.amount) || 0) - Math.round((Number(rec.amount) || 0) / 1.1)),
          amount: Number(rec.amount) || 0,
          memo: rec.memo
        });
      });

      // Number formatting for currency columns
      worksheet.getColumn('supplyAmount').numFmt = '#,##0';
      worksheet.getColumn('tax').numFmt = '#,##0';
      worksheet.getColumn('amount').numFmt = '#,##0';
    }

    const exportFileName = `회계장부_${Date.now()}.xlsx`;
    const exportPath = path.join(__dirname, '..', 'uploads', exportFileName);
    await workbook.xlsx.writeFile(exportPath);

    res.download(exportPath, exportFileName);
  } catch (error) {
    console.error('엑셀 내보내기 에러:', error);
    res.status(500).json({ error: error.message });
  }
});

// 5. Export Proof Evidence PDF (날짜별 영수증 증빙철 PDF 생성)
app.post('/api/export/pdf', async (req, res) => {
  try {
    const { records } = req.body;
    const sorted = [...(records || [])].sort((a, b) => (a.date || '').localeCompare(b.date || ''));

    const pdfDoc = await PDFDocument.create();
    
    // Summary cover page
    let page = pdfDoc.addPage([595.28, 841.89]); // A4 Size
    const { width, height } = page.getSize();

    page.drawText('영수증 증빙 철 (Receipt Ledger)', {
      x: 50,
      y: height - 80,
      size: 22,
      color: rgb(0, 0.35, 0.29)
    });

    page.drawText(`생성일시: ${new Date().toLocaleString('ko-KR')} | 총 ${sorted.length}건`, {
      x: 50,
      y: height - 110,
      size: 11,
      color: rgb(0.3, 0.3, 0.3)
    });

    let currentY = height - 150;
    sorted.forEach((item, idx) => {
      if (currentY < 60) {
        page = pdfDoc.addPage([595.28, 841.89]);
        currentY = height - 80;
      }
      const lineText = `${idx + 1}. [${item.date || '날짜미상'}] ${item.merchant || '상호없음'} - ${(Number(item.amount) || 0).toLocaleString()}원 (${item.items || '품목요약 없음'})`;
      page.drawText(lineText, {
        x: 50,
        y: currentY,
        size: 10,
        color: rgb(0.1, 0.1, 0.1)
      });
      currentY -= 22;
    });

    // Embed individual receipt images into subsequent pages
    for (const item of sorted) {
      if (item.filePath) {
        const diskPath = path.join(__dirname, '..', item.filePath.replace(/^\//, ''));
        if (fs.existsSync(diskPath)) {
          const ext = path.extname(diskPath).toLowerCase();
          if (['.jpg', '.jpeg', '.png'].includes(ext)) {
            const imgBytes = fs.readFileSync(diskPath);
            let img;
            if (ext === '.png') {
              img = await pdfDoc.embedPng(imgBytes);
            } else {
              img = await pdfDoc.embedJpg(imgBytes);
            }

            const imgPage = pdfDoc.addPage([595.28, 841.89]);
            imgPage.drawText(`[증빙] ${item.date} - ${item.merchant} (${(Number(item.amount) || 0).toLocaleString()}원)`, {
              x: 40,
              y: 800,
              size: 13,
              color: rgb(0, 0.35, 0.29)
            });

            const scale = Math.min(500 / img.width, 700 / img.height, 1);
            imgPage.drawImage(img, {
              x: 40,
              y: 800 - (img.height * scale) - 20,
              width: img.width * scale,
              height: img.height * scale
            });
          }
        }
      }
    }

    const pdfBytes = await pdfDoc.save();
    const pdfFileName = `증빙철_${Date.now()}.pdf`;
    const pdfPath = path.join(__dirname, '..', 'uploads', pdfFileName);
    fs.writeFileSync(pdfPath, pdfBytes);

    res.download(pdfPath, pdfFileName);
  } catch (error) {
    console.error('PDF 내보내기 에러:', error);
    res.status(500).json({ error: error.message });
  }
});

// 6. Export Audit Presentation (감사용 나열 PPTX 생성)
const pptxgen = require('pptxgenjs');

app.post('/api/export/ppt', async (req, res) => {
  try {
    const { records } = req.body;
    const sorted = [...(records || [])].sort((a, b) => (a.date || '').localeCompare(b.date || ''));

    const pptx = new pptxgen();
    pptx.layout = 'LAYOUT_16x9';

    // Title Slide
    const titleSlide = pptx.addSlide();
    titleSlide.background = { color: '0F1113' };
    titleSlide.addText('지출 증빙 및 영수증 감사 보고서', {
      x: 1.0,
      y: 2.2,
      w: 11.3,
      fontSize: 28,
      bold: true,
      color: 'FFFFFF'
    });
    titleSlide.addText(`작성일시: ${new Date().toLocaleDateString('ko-KR')} | 총 ${sorted.length}건 지출 내역 증빙`, {
      x: 1.0,
      y: 3.2,
      w: 11.3,
      fontSize: 14,
      color: '83CABD'
    });

    // Individual Receipt Audit Slides
    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i];
      const slide = pptx.addSlide();
      slide.background = { color: 'F8FAFC' };

      // Header Tag
      slide.addText(`증빙 번호 #${i + 1} | 일자: ${item.date || '미상'}`, {
        x: 0.8,
        y: 0.5,
        w: 11.7,
        fontSize: 14,
        bold: true,
        color: '005B4B'
      });

      // Left Column: Metadata Box
      const metaRows = [
        [{ text: '구분 항목', options: { bold: true, fill: { color: 'EDF7F4' } } }, { text: '상세 내용', options: { bold: true, fill: { color: 'EDF7F4' } } }],
        ['거래일자', item.date || '-'],
        ['거래처/가맹점', item.merchant || '-'],
        ['구입품목/적요', item.items || '-'],
        ['결제수단', item.paymentMethod || '카드'],
        ['공급가액', `${(Number(item.supplyAmount) || Math.round((Number(item.amount) || 0) / 1.1)).toLocaleString()} 원`],
        ['부가가치세', `${(Number(item.tax) || (Number(item.amount) || 0) - Math.round((Number(item.amount) || 0) / 1.1)).toLocaleString()} 원`],
        ['합계금액', `${(Number(item.amount) || 0).toLocaleString()} 원`],
        ['비고/용도', item.memo || '일반 경비 지출']
      ];

      slide.addTable(metaRows, {
        x: 0.8,
        y: 1.1,
        w: 5.2,
        fontSize: 11,
        border: { type: 'solid', pt: 1, color: 'CBD5E1' }
      });

      // Right Column: Receipt Image
      if (item.filePath) {
        const diskPath = path.join(__dirname, '..', item.filePath.replace(/^\//, ''));
        if (fs.existsSync(diskPath)) {
          const ext = path.extname(diskPath).toLowerCase();
          if (['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
            slide.addImage({
              path: diskPath,
              x: 6.4,
              y: 1.1,
              w: 6.0,
              h: 5.6,
              sizing: { type: 'contain' }
            });
          }
        }
      }
    }

    const pptFileName = `감사증빙보고서_${Date.now()}.pptx`;
    const pptPath = path.join(__dirname, '..', 'uploads', pptFileName);
    await pptx.writeFile({ fileName: pptPath });

    res.download(pptPath, pptFileName);
  } catch (error) {
    console.error('PPT 내보내기 에러:', error);
    res.status(500).json({ error: error.message });
  }
});

// 7. Church Specialized Exporters (유년부 2026 회계장부 및 4분할 A4 감사증빙철)
app.post('/api/export/church-excel', async (req, res) => {
  try {
    let { records, incomeRecords } = req.body || {};
    if (!records || records.length === 0) records = getAllReceipts();
    if (!incomeRecords) incomeRecords = getAllIncome();
    const { exportPath, exportFileName } = await generateChurchLedgerExcel(records, incomeRecords);
    res.download(exportPath, exportFileName);
  } catch (error) {
    console.error('교회 회계장부 엑셀 내보내기 에러:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/export/church-pptx', async (req, res) => {
  try {
    const { records } = req.body;
    const { exportPath, exportFileName } = await generateChurchAuditPptx(records);
    res.download(exportPath, exportFileName);
  } catch (error) {
    console.error('교회 감사증빙 PPTX 내보내기 에러:', error);
    res.status(500).json({ error: error.message });
  }
});

// 7.5 Weekly Bulletin Archive & Recap Endpoints (Local Express Parity)
app.get('/api/bulletins', (req, res) => {
  try {
    const { db } = require('./db');
    const year = req.query.year;
    const q = String(req.query.q || '').trim();
    let sql = `SELECT * FROM bulletins WHERE 1=1`;
    const params = [];
    if (year && /^\d{4}$/.test(year)) {
      sql += ` AND bulletin_date LIKE ?`;
      params.push(`${year}-%`);
    }
    if (q) {
      sql += ` AND (sermon_title LIKE ? OR scripture LIKE ? OR this_week_activity LIKE ? OR announcements LIKE ? OR raw_text LIKE ?)`;
      const like = `%${q}%`;
      params.push(like, like, like, like, like);
    }
    sql += ` ORDER BY bulletin_date DESC, created_at DESC`;
    const rows = db.prepare(sql).all(...params).map((r) => ({
      id: r.id,
      bulletinDate: r.bulletin_date || '',
      issueNo: r.issue_no || '',
      fileName: r.file_name || '',
      sermonTitle: r.sermon_title || '',
      scripture: r.scripture || '',
      preacher: r.preacher || '',
      thisWeekActivity: r.this_week_activity || '',
      nextWeekActivity: r.next_week_activity || '',
      announcements: r.announcements || '',
      memoryVerse: r.memory_verse || '',
      sundayOffering: Number(r.sunday_offering) || 0,
      thanksOffering: Number(r.thanks_offering) || 0,
      totalOffering: Number(r.total_offering) || 0,
      totalEnrolled: Number(r.total_enrolled) || 0,
      totalAttendance: Number(r.total_attendance) || 0,
      totalScore: Number(r.total_score) || 0,
      classStats: (() => { try { return JSON.parse(r.class_stats_json || '[]'); } catch { return []; } })(),
      rawText: r.raw_text || '',
      createdAt: r.created_at || ''
    }));
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/bulletins', (req, res) => {
  try {
    const { db } = require('./db');
    const b = req.body || {};
    const id = b.id || `bul_${b.bulletinDate || Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT OR REPLACE INTO bulletins
      (id, bulletin_date, issue_no, file_name, sermon_title, scripture, preacher, this_week_activity, next_week_activity, announcements, memory_verse, sunday_offering, thanks_offering, total_offering, total_enrolled, total_attendance, total_score, class_stats_json, raw_text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, b.bulletinDate || '', b.issueNo || '', b.fileName || '',
      b.sermonTitle || '', b.scripture || '', b.preacher || '',
      b.thisWeekActivity || '', b.nextWeekActivity || '', b.announcements || '', b.memoryVerse || '',
      Number(b.sundayOffering) || 0, Number(b.thanksOffering) || 0, Number(b.totalOffering) || 0,
      Number(b.totalEnrolled) || 0, Number(b.totalAttendance) || 0, Number(b.totalScore) || 0,
      JSON.stringify(Array.isArray(b.classStats) ? b.classStats : []), b.rawText || '', createdAt
    );
    res.json({ success: true, data: { ...b, id, createdAt } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/bulletins/:id', (req, res) => {
  try {
    const { db } = require('./db');
    db.prepare(`DELETE FROM bulletins WHERE id = ?`).run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/bulletins/parse-ai', async (req, res) => {
  try {
    const rawText = String(req.body?.rawText || '').trim();
    const fileName = String(req.body?.fileName || '').trim();
    if (!rawText) return res.status(400).json({ success: false, error: 'rawText가 필요합니다.' });

    const prompt = `당신은 교회 주보 텍스트 구조화 파서입니다. 주보 양식이 바뀌더라도 아래 원문에서 항목을 찾아 순수 JSON 객체 하나만 반환하세요(마크다운 코드블록 금지).
파일명: ${fileName}
출력 스키마:
{
  "bulletinDate": "YYYY-MM-DD",
  "issueNo": "",
  "sermonTitle": "",
  "scripture": "",
  "preacher": "",
  "thisWeekActivity": "",
  "nextWeekActivity": "",
  "announcements": "",
  "memoryVerse": "",
  "sundayOffering": 0,
  "thanksOffering": 0,
  "totalOffering": 0,
  "totalEnrolled": 0,
  "totalAttendance": 0,
  "totalScore": 0,
  "classStats": [
    { "grade": "", "className": "", "teacher": "", "enrolled": 0, "attendance": 0, "score": 0, "isPerfect": false }
  ]
}
원문:
${rawText.slice(0, 8000)}`;

    const https = require('https');
    const agent = new https.Agent({ rejectUnauthorized: false });
    const aiRes = await axios.post(`${appConfig.ollamaHost}/api/generate`, {
      model: appConfig.model,
      prompt,
      stream: false,
      format: 'json'
    }, { timeout: 60000, httpsAgent: agent });

    const txt = String(aiRes.data?.response || '').trim();
    const match = txt.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('AI 응답에서 JSON을 추출하지 못했습니다.');
    const parsed = JSON.parse(match[0]);
    res.json({ success: true, data: parsed });
  } catch (err) {
    res.status(502).json({ success: false, error: err.message });
  }
});

app.post('/api/bulletins/recap', async (req, res) => {
  try {
    const { db } = require('./db');
    const year = parseInt(req.body.year, 10) || new Date().getFullYear();
    const startMonth = Math.max(1, Math.min(12, parseInt(req.body.startMonth, 10) || 1));
    const endMonth = Math.max(startMonth, Math.min(12, parseInt(req.body.endMonth, 10) || 12));
    const startDate = `${year}-${String(startMonth).padStart(2, '0')}-01`;
    const endDate = `${year}-${String(endMonth).padStart(2, '0')}-31`;

    const bulletins = db.prepare(`SELECT * FROM bulletins WHERE bulletin_date >= ? AND bulletin_date <= ? ORDER BY bulletin_date ASC`).all(startDate, endDate).map((r) => ({
      bulletinDate: r.bulletin_date || '',
      issueNo: r.issue_no || '',
      sermonTitle: r.sermon_title || '',
      scripture: r.scripture || '',
      preacher: r.preacher || '',
      thisWeekActivity: r.this_week_activity || '',
      announcements: r.announcements || '',
      sundayOffering: Number(r.sunday_offering) || 0,
      thanksOffering: Number(r.thanks_offering) || 0,
      totalOffering: Number(r.total_offering) || 0,
      totalEnrolled: Number(r.total_enrolled) || 0,
      totalAttendance: Number(r.total_attendance) || 0,
      totalScore: Number(r.total_score) || 0,
      classStats: (() => { try { return JSON.parse(r.class_stats_json || '[]'); } catch { return []; } })()
    }));
    const expenses = db.prepare(`SELECT date, code, amount FROM receipts WHERE date >= ? AND date <= ?`).all(startDate, endDate);

    const count = bulletins.length;
    const sumSunday = bulletins.reduce((a, b) => a + b.sundayOffering, 0);
    const sumThanks = bulletins.reduce((a, b) => a + b.thanksOffering, 0);
    const sumOffering = bulletins.reduce((a, b) => a + b.totalOffering, 0);
    const sumTotalScore = bulletins.reduce((a, b) => a + b.totalScore, 0);
    const withAtt = bulletins.filter((b) => b.totalAttendance > 0);
    const avgAttendance = withAtt.length ? Math.round((withAtt.reduce((a, b) => a + b.totalAttendance, 0) / withAtt.length) * 10) / 10 : 0;
    const avgEnrolled = withAtt.length ? Math.round((withAtt.reduce((a, b) => a + b.totalEnrolled, 0) / withAtt.length) * 10) / 10 : 0;
    const totalPeriodExpense = expenses.reduce((a, e) => a + (Number(e.amount) || 0), 0);

    const classMap = new Map();
    for (const b of bulletins) {
      for (const c of (b.classStats || [])) {
        const key = `${c.grade || ''}::${c.className || ''}`;
        if (!classMap.has(key)) {
          classMap.set(key, {
            grade: c.grade || '', className: c.className || '', teacher: c.teacher || '',
            weeks: 0, totalEnrolled: 0, totalAttendance: 0, totalScore: 0, perfectWeeks: 0
          });
        }
        const agg = classMap.get(key);
        agg.weeks += 1;
        if (c.teacher) agg.teacher = c.teacher;
        agg.totalEnrolled += Number(c.enrolled) || 0;
        agg.totalAttendance += Number(c.attendance) || 0;
        agg.totalScore += Number(c.score) || 0;
        if (c.isPerfect) agg.perfectWeeks += 1;
      }
    }
    const classTotals = Array.from(classMap.values()).map((a) => ({
      ...a,
      avgAttendance: a.weeks ? Math.round((a.totalAttendance / a.weeks) * 10) / 10 : 0,
      avgScore: a.weeks ? Math.round((a.totalScore / a.weeks) * 10) / 10 : 0,
      attendanceRate: a.totalEnrolled > 0 ? Math.round((a.totalAttendance / a.totalEnrolled) * 1000) / 10 : 0
    }));

    let aiSummary = '';
    if (req.body.generateAiSummary && count > 0) {
      const digest = bulletins.map((b) => `- [${b.bulletinDate}] 설교: "${b.sermonTitle}" (${b.scripture}) | 활동: ${b.thisWeekActivity || '-'} | 출석: ${b.totalAttendance}/${b.totalEnrolled} | 헌금: ${b.totalOffering.toLocaleString()}원`).join('\n');
      const prompt = `교회 유년부 ${year}년 ${startMonth}월~${endMonth}월 사역 결산 Recap 보고서를 한국어 마크다운으로 요약해 주세요.\n주보(${count}주), 동일기간 회계지출(${totalPeriodExpense.toLocaleString()}원, ${expenses.length}건):\n${digest}`;
      try {
        const https = require('https');
        const agent = new https.Agent({ rejectUnauthorized: false });
        const aiRes = await axios.post(`${appConfig.ollamaHost}/api/generate`, { model: appConfig.model, prompt, stream: false }, { timeout: 60000, httpsAgent: agent });
        aiSummary = aiRes.data?.response || '';
      } catch (e) {
        aiSummary = `⚠️ AI 리캡 생성 실패: ${e.message}`;
      }
    }

    res.json({
      success: true,
      data: {
        year, startMonth, endMonth,
        bulletinCount: count, avgAttendance, avgEnrolled,
        sumSundayOffering: sumSunday, sumThanksOffering: sumThanks, sumTotalOffering: sumOffering,
        sumTotalScore, classTotals,
        periodExpenseTotal: totalPeriodExpense, periodExpenseCount: expenses.length,
        timeline: bulletins.map((b) => ({
          date: b.bulletinDate, issueNo: b.issueNo, sermonTitle: b.sermonTitle,
          scripture: b.scripture, activity: b.thisWeekActivity,
          attendance: b.totalAttendance, enrolled: b.totalEnrolled, offering: b.totalOffering
        })),
        aiSummary
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7-1. Payment Claims & 3-Step Electronic Approval (청구서 & 전자결재)
app.get('/api/claims/pins', (req, res) => {
  try {
    res.json({ success: true, data: getApprovalPinStatus() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/claims/pins', (req, res) => {
  try {
    const b = req.body || {};
    const status = saveApprovalPins({
      accountantPin: b.accountantPin,
      directorPin: b.directorPin,
      ministerPin: b.ministerPin
    });
    res.json({ success: true, data: status });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/claims', (req, res) => {
  try {
    const year = req.query.year && /^\d{4}$/.test(req.query.year) ? Number(req.query.year) : null;
    res.json({ success: true, data: getAllClaims(year) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/claims', (req, res) => {
  try {
    const b = req.body || {};
    const targetYear = b.fiscalYear || (b.claimDate ? String(b.claimDate).slice(0, 4) : new Date().getFullYear());
    if (isPastYear(targetYear) || isPastYear(b.claimDate)) return pastYearForbidden(res, `${targetYear}년`);
    const created = insertClaim(b);
    res.json({ success: true, data: created });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/claims/:id', (req, res) => {
  try {
    const existing = getClaimById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: '청구서를 찾을 수 없습니다.' });
    const b = req.body || {};
    if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate) || isPastYear(b.fiscalYear) || isPastYear(b.claimDate)) {
      return pastYearForbidden(res);
    }
    const updated = updateClaim(req.params.id, b);
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/claims/:id', (req, res) => {
  try {
    const existing = getClaimById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: '청구서를 찾을 수 없습니다.' });
    if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate)) {
      return pastYearForbidden(res);
    }
    deleteClaim(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function buildApprovalPatch(role, { signerName, signatureData, pin }) {
  const name = String(signerName || '').trim() || '자필서명';
  const sig = String(signatureData || '').trim();
  if (role !== 'submit' && !/^data:image\/(png|jpeg|webp);base64,/.test(sig)) {
    return { statusCode: 400, error: '자필 서명을 입력해주세요.' };
  }
  const pins = getApprovalPins();
  const requiredPin = role === 'accountant' ? pins.accountantPin
    : role === 'director' ? pins.directorPin
    : role === 'minister' ? pins.ministerPin
    : '';
  if (requiredPin && !verifySecret(pin, requiredPin)) {
    return { statusCode: 403, error: '결재자 PIN이 일치하지 않습니다.' };
  }
  const now = new Date().toISOString();
  if (role === 'submit') return { patch: { status: 'PENDING_ACCOUNTANT', rejectReason: '' } };
  if (role === 'accountant') return { patch: { accountantName: name, accountantApprovedAt: now, accountantSignature: sig, status: 'PENDING_DIRECTOR', rejectReason: '' } };
  if (role === 'director') return { patch: { directorName: name, directorApprovedAt: now, directorSignature: sig, status: 'PENDING_MINISTER', rejectReason: '' } };
  if (role === 'minister') return { patch: { ministerName: name, ministerApprovedAt: now, ministerSignature: sig, status: 'APPROVED', rejectReason: '' } };
  return { statusCode: 400, error: '유효하지 않은 결재 단계입니다.' };
}

function buildRejectionPatch(role, { pin, reason }) {
  const pins = getApprovalPins();
  const suppliedPin = String(pin || '').trim();
  const rolePin = role === 'accountant' ? pins.accountantPin
    : role === 'director' ? pins.directorPin
    : role === 'minister' ? pins.ministerPin
    : '';
  if (rolePin) {
    if (!verifySecret(suppliedPin, rolePin)) return { statusCode: 403, error: '결재자 PIN이 일치하지 않습니다.' };
  } else if (pins.accountantPin || pins.directorPin || pins.ministerPin) {
    const validAny = [pins.accountantPin, pins.directorPin, pins.ministerPin].filter(Boolean).some(st => verifySecret(suppliedPin, st));
    if (!validAny) return { statusCode: 403, error: '반려하려면 결재자 PIN을 입력해주세요.' };
  }
  return { patch: { status: 'REJECTED', rejectReason: String(reason || '').trim() || '반려됨' } };
}

app.post('/api/claims/:id/approve', (req, res) => {
  try {
    const waitSec = checkPinRateLimit(req, 'claims');
    if (waitSec > 0) return res.status(429).json({ success: false, error: `PIN 오입력 제한: ${waitSec}초 후 다시 시도하세요.` });
    const existing = getClaimById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: '청구서를 찾을 수 없습니다.' });
    if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate)) {
      return pastYearForbidden(res);
    }
    const { role, signerName, signatureData, pin } = req.body || {};
    const result = buildApprovalPatch(role, { signerName, signatureData, pin });
    if (result.error) {
      if (result.statusCode === 403) recordPinFailure(req, 'claims');
      return res.status(result.statusCode).json({ success: false, error: result.error });
    }
    clearPinFailures(req, 'claims');
    const updated = updateClaim(req.params.id, result.patch);
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/claims/:id/reject', (req, res) => {
  try {
    const waitSec = checkPinRateLimit(req, 'claims');
    if (waitSec > 0) return res.status(429).json({ success: false, error: `PIN 오입력 제한: ${waitSec}초 후 다시 시도하세요.` });
    const existing = getClaimById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: '청구서를 찾을 수 없습니다.' });
    if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate)) {
      return pastYearForbidden(res);
    }
    const result = buildRejectionPatch(req.body?.role, { pin: req.body?.pin, reason: req.body?.reason });
    if (result.error) {
      if (result.statusCode === 403) recordPinFailure(req, 'claims');
      return res.status(result.statusCode).json({ success: false, error: result.error });
    }
    clearPinFailures(req, 'claims');
    const updated = updateClaim(req.params.id, result.patch);
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/claims/:id/sign-link', (req, res) => {
  try {
    const existing = getClaimById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: '청구서를 찾을 수 없습니다.' });
    if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate)) {
      return pastYearForbidden(res);
    }
    const role = String(req.body?.role || '').trim();
    if (!['accountant', 'director', 'minister'].includes(role)) {
      return res.status(400).json({ success: false, error: '유효하지 않은 결재 단계입니다.' });
    }
    const link = createClaimSignLink(req.params.id, role);
    res.json({
      success: true,
      data: {
        token: link.token,
        role: link.role,
        expiresAt: link.expiresAt,
        path: `/sign.html?token=${link.token}`
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/sign-request/:token', (req, res) => {
  try {
    const link = getClaimSignLink(req.params.token);
    if (!link) return res.status(404).json({ success: false, error: '유효하지 않은 서명 요청 링크입니다.' });
    if (new Date(link.expiresAt).getTime() < Date.now()) {
      return res.status(410).json({ success: false, error: '만료된 서명 요청 링크입니다.' });
    }
    const claim = getClaimById(link.claimId);
    if (!claim) return res.status(404).json({ success: false, error: '청구서를 찾을 수 없습니다.' });
    const pins = getApprovalPins();
    const rolePin = link.role === 'accountant' ? pins.accountantPin
      : link.role === 'director' ? pins.directorPin
      : link.role === 'minister' ? pins.ministerPin
      : '';
    res.json({
      success: true,
      data: {
        token: link.token,
        role: link.role,
        usedAt: link.usedAt,
        expiresAt: link.expiresAt,
        pinRequired: Boolean(rolePin),
        claim
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/sign-request/:token', (req, res) => {
  try {
    const link = getClaimSignLink(req.params.token);
    if (!link) return res.status(404).json({ success: false, error: '유효하지 않은 서명 요청 링크입니다.' });
    if (link.usedAt) return res.status(409).json({ success: false, error: '이미 처리된 서명 요청입니다.' });
    if (new Date(link.expiresAt).getTime() < Date.now()) {
      return res.status(410).json({ success: false, error: '만료된 서명 요청 링크입니다.' });
    }
    const existing = getClaimById(link.claimId);
    if (!existing) return res.status(404).json({ success: false, error: '청구서를 찾을 수 없습니다.' });
    if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate)) {
      return pastYearForbidden(res);
    }
    const { action = 'approve', signerName, signatureData, pin, reason } = req.body || {};
    const result = action === 'reject'
      ? buildRejectionPatch(link.role, { pin, reason })
      : buildApprovalPatch(link.role, { signerName, signatureData, pin });
    if (result.error) return res.status(result.statusCode).json({ success: false, error: result.error });
    const updated = updateClaim(link.claimId, result.patch);
    markClaimSignLinkUsed(link.token);
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/claims/:id/sync-ledger', (req, res) => {
  try {
    const existing = getClaimById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: '청구서를 찾을 수 없습니다.' });
    if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate)) return pastYearForbidden(res);
    if (existing.status !== 'APPROVED') {
      return res.status(400).json({ success: false, error: '최종 승인(APPROVED)된 청구서만 장부에 반영할 수 있습니다.' });
    }
    if (existing.ledgerSyncedAt) {
      return res.status(400).json({ success: false, error: '이미 장부에 반영된 청구서입니다.' });
    }

    const mode = req.body?.mode === 'both' ? 'both' : 'income';
    const targetDate = existing.receiptDate || existing.claimDate || new Date().toISOString().split('T')[0];
    const items = Array.isArray(existing.items) ? existing.items : [];
    const firstDesc = items[0] ? `${items[0].codeLabel || ''}${items[0].detail ? ' - ' + items[0].detail : ''}` : '청구액';
    const summaryLabel = items.length > 1 ? `${firstDesc} 외 ${items.length - 1}건` : firstDesc;

    const incId = `inc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    insertIncome({
      id: incId,
      date: targetDate,
      code: 'A01',
      codeLabel: '청구액(부서예산 청구)',
      donator: `${existing.departmentGroup || '교육'}사역원 ${existing.departmentName || '유년'}부`,
      itemName: `[청구서] ${summaryLabel}`,
      quantity: 1,
      amount: Number(existing.totalAmount) || 0,
      isInKind: false,
      memo: `청구서 연동 (${existing.id})`
    });

    let createdExpenseCount = 0;
    if (mode === 'both') {
      for (const it of items) {
        const amt = Number(it.amount) || 0;
        if (amt <= 0) continue;
        const sup = Math.round(amt / 1.1);
        insertReceipt({
          id: `rec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          date: targetDate,
          merchant: `${existing.departmentName || '유년'}부 청구정산`,
          items: it.detail || it.codeLabel || '청구 항목',
          quantity: Number(it.quantity) || 1,
          amount: amt,
          tax: amt - sup,
          supplyAmount: sup,
          paymentMethod: '계좌이체',
          code: it.code || 'H04',
          codeLabel: it.codeLabel || '',
          memo: `청구서 연동 (${existing.id})`
        });
        createdExpenseCount++;
      }
    }

    const now = new Date().toISOString();
    const updated = updateClaim(existing.id, { ledgerSyncedAt: now, syncedIncomeId: incId });
    res.json({ success: true, data: updated, createdIncomeId: incId, createdExpenseCount });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/claims/:id/export-excel', async (req, res) => {
  try {
    const claim = getClaimById(req.params.id);
    if (!claim) return res.status(404).json({ success: false, error: '청구서를 찾을 수 없습니다.' });
    const { exportPath, exportFileName } = await generateClaimExcel(claim);
    res.download(exportPath, exportFileName);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7-2. Kakao i OpenBuilder Chatbot Webhook + Pending Queue (회계 확인 후 장부 반영)
app.post('/api/kakao/webhook', async (req, res) => {
  const kakaoReply = (text) => res.json({
    version: '2.0',
    template: { outputs: [{ simpleText: { text } }] }
  });
  try {
    const utterance = String(req.body?.userRequest?.utterance || '').trim();
    const senderKey = String(req.body?.userRequest?.user?.id || '');
    if (/^(예산|잔액|현황|집행|결산)/.test(utterance)) {
      const curY = new Date().getFullYear();
      const summary = getBudgetSummary(curY);
      return kakaoReply(
        `📊 ${curY}년 유년부 예산 현황\n• 총 예산: ${summary.totalBudget.toLocaleString()}원\n• 실지출: ${summary.totalSpent.toLocaleString()}원 (${summary.overallBurnRate}%)\n• 청구대기: ${(summary.totalPendingClaims || 0).toLocaleString()}원\n• 잔여예산: ${summary.totalRemaining.toLocaleString()}원`
      );
    }
    const quickMatch = utterance.match(/^(.+?)\s+([0-9,]+)\s*원?$/);
    if (quickMatch) {
      const desc = quickMatch[1].trim();
      const amount = Number(quickMatch[2].replace(/,/g, '')) || 0;
      if (amount > 0) {
        const today = new Date().toISOString().split('T')[0];
        const inferred = inferChurchCode(desc, desc, '');
        const sup = Math.round(amount / 1.1);
        insertPendingKakaoReceipt({
          senderKey,
          date: today,
          merchant: desc,
          items: desc,
          quantity: 1,
          amount,
          tax: amount - sup,
          supplyAmount: sup,
          paymentMethod: '카드',
          code: inferred.code,
          codeLabel: inferred.label,
          memo: '[카톡 접수]'
        });
        return kakaoReply(`📩 유년부 회계 대기함에 접수되었습니다!\n• 날짜: ${today}\n• 내용: ${desc}\n• 금액: ${amount.toLocaleString()}원\n• 예상과목: [${inferred.code}] ${inferred.label}\n\n👉 회계 확인 후 [OK] 시 장부에 반영됩니다.`);
      }
    }
    return kakaoReply('📌 유년부 회계 카톡 연동 안내\n1. 영수증 사진 전송 → 회계 대기함 접수\n2. "상호명 금액" 입력 → 회계 대기함 접수\n3. "예산" 입력 → 올해 예산·잔액 조회');
  } catch (err) {
    return kakaoReply(`오류: ${err.message}`);
  }
});

app.get('/api/kakao/pending', (req, res) => {
  try {
    res.json({ success: true, data: getPendingKakaoReceipts() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/kakao/pending/:id/approve', (req, res) => {
  try {
    const p = getPendingKakaoById(req.params.id);
    if (!p) return res.status(404).json({ success: false, error: '대기 항목을 찾을 수 없습니다.' });
    if (p.status !== 'PENDING') return res.status(400).json({ success: false, error: '이미 처리된 항목입니다.' });

    const b = req.body || {};
    const finalDate = b.date || p.date || new Date().toISOString().split('T')[0];
    if (isPastYear(finalDate)) return pastYearForbidden(res, `${finalDate.slice(0, 4)}년`);

    const amount = b.amount !== undefined ? Number(b.amount) : p.amount;
    const supplyAmount = Math.round(amount / 1.1);
    const tax = amount - supplyAmount;
    const code = b.code || p.code || 'H04';
    const foundCode = ALL_CHURCH_CODES.find(c => c.code === code);
    const record = insertReceipt({
      id: `rec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      date: finalDate,
      merchant: b.merchant !== undefined ? b.merchant : p.merchant,
      items: b.items !== undefined ? b.items : p.items,
      quantity: b.quantity !== undefined ? Number(b.quantity) : p.quantity,
      amount,
      tax,
      supplyAmount,
      paymentMethod: b.paymentMethod || p.paymentMethod || '카드',
      code,
      codeLabel: b.codeLabel || (foundCode ? foundCode.label : p.codeLabel),
      memo: b.memo !== undefined ? b.memo : p.memo,
      filePath: p.filePath || null,
      fileName: p.fileName || null
    });
    updatePendingKakaoStatus(p.id, 'APPROVED');
    res.json({ success: true, record });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/kakao/pending/:id/reject', (req, res) => {
  try {
    const p = getPendingKakaoById(req.params.id);
    if (!p) return res.status(404).json({ success: false, error: '대기 항목을 찾을 수 없습니다.' });
    updatePendingKakaoStatus(p.id, 'REJECTED');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. Graceful Shutdown Endpoint
app.post('/api/shutdown', (req, res) => {
  res.json({ success: true, message: 'Receipt Ledger 서버가 안전하게 종료됩니다.' });
  setTimeout(() => {
    console.log('[Receipt Ledger] Shutdown requested by client. Exiting cleanly...');
    process.exit(0);
  }, 600);
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`====================================================`);
    console.log(` [Receipt Ledger Server] Ready on http://localhost:${PORT}`);
    console.log(`====================================================`);
  });
}

module.exports = app;
