/**
 * Cloudflare Pages Functions — Catch-All Serverless API for Yoonikon Receipt Ledger
 *
 * Environment Variables (Cloudflare Pages Settings -> Environment Variables):
 * - DB              : D1 Database binding (defined in wrangler.toml)
 * - APP_PIN         : (Optional) PIN/Password for web access protection
 * - AUTH_SECRET     : (Optional) Secret for HMAC session signing (falls back to APP_PIN)
 * - GEMINI_API_KEY  : Google Gemini API Key (Free Tier supported)
 * - GAS_BRIDGE_URL  : Google Apps Script Web App URL for Google Drive WebP storage
 * - GAS_SECRET      : Shared secret matching GAS Script Property GAS_SECRET
 */

import { ALL_CHURCH_CODES, ALL_INCOME_CODES, DEFAULT_2026_BUDGET, DEFAULT_DEPARTMENTS, inferChurchCode } from './_shared/church_rules.js';

const DEFAULT_SYSTEM_PROMPT = `You are an expert receipt OCR parsing assistant.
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
- If uncertain about any field, leave empty string or 0, do not invent values.`;

const DEFAULT_CONFIG = {
  aiProvider: 'gemini',
  geminiModel: 'gemini-2.5-flash',
  ollamaHost: '',
  model: 'gemma4:latest',
  systemPrompt: DEFAULT_SYSTEM_PROMPT
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    }
  });
}

// ----------------------------------------------------
// HMAC-SHA256 Session Token (Web Crypto API)
// ----------------------------------------------------
async function signToken(payloadStr, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payloadStr));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${btoa(payloadStr)}.${b64}`;
}

async function verifyToken(token, secret) {
  if (!token || !token.includes('.')) return false;
  const [b64Payload, sig] = token.split('.');
  try {
    const payloadStr = atob(b64Payload);
    const expected = await signToken(payloadStr, secret);
    if (expected !== `${b64Payload}.${sig}`) return false;
    const parsed = JSON.parse(payloadStr);
    if (parsed.exp && Date.now() > parsed.exp) return false;
    return true;
  } catch {
    return false;
  }
}

function getBearerToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/ledger_token=([^;]+)/);
  if (match) return decodeURIComponent(match[1]);
  const url = new URL(request.url);
  return url.searchParams.get('token') || '';
}

// ----------------------------------------------------
// D1 Helpers
// ----------------------------------------------------
async function loadConfig(env) {
  try {
    const row = await env.DB.prepare(`SELECT value FROM app_settings WHERE key = 'ai_config'`).first();
    if (row && row.value) {
      return { ...DEFAULT_CONFIG, ...JSON.parse(row.value) };
    }
  } catch {
    // app_settings table might not exist yet
  }
  return { ...DEFAULT_CONFIG };
}

async function saveConfig(env, patch) {
  const current = await loadConfig(env);
  const merged = { ...current, ...patch };
  await env.DB.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('ai_config', ?, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
  ).bind(JSON.stringify(merged)).run();
  return merged;
}

function mapReceiptRow(r) {
  return {
    id: r.id,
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
    createdAt: r.created_at || ''
  };
}

function mapIncomeRow(r) {
  return {
    id: r.id,
    date: r.date || '',
    code: r.code || 'A01',
    codeLabel: r.code_label || '',
    donator: r.donator || '',
    itemName: r.item_name || '',
    quantity: Number(r.quantity) || 1,
    amount: Number(r.amount) || 0,
    isInKind: Boolean(r.is_in_kind),
    memo: r.memo || '',
    createdAt: r.created_at || ''
  };
}

function mapBulletinRow(r) {
  return {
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
  };
}

async function runTextAI(env, config, prompt) {
  if ((config.aiProvider || 'gemini') === 'ollama') {
    const host = (config.ollamaHost || '').replace(/\/+$/, '');
    if (!host) throw new Error('Ollama 호스트 URL이 설정되지 않았습니다.');
    const res = await fetch(`${host}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: config.model || 'gemma4:latest', prompt, stream: false })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || `Ollama 오류 (${res.status})`);
    return data.response || '';
  }
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY 환경변수가 설정되지 않았습니다.');
  const model = config.geminiModel || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.3 }
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Gemini API 오류 (${res.status})`);
  return data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

async function getBudgetItemsD1(env, year) {
  const y = parseInt(year, 10) || new Date().getFullYear();
  let { results } = await env.DB.prepare(`SELECT * FROM budget_items WHERE year = ? ORDER BY code ASC`).bind(y).all();

  if (!results || results.length === 0) {
    const stmts = ALL_CHURCH_CODES.map((item) => {
      const defaultAmt = y === 2026 && DEFAULT_2026_BUDGET[item.code] !== undefined ? DEFAULT_2026_BUDGET[item.code] : 0;
      return env.DB.prepare(
        `INSERT OR IGNORE INTO budget_items (year, code, code_label, category, amount, memo) VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(y, item.code, item.label, item.category, defaultAmt, '');
    });
    await env.DB.batch(stmts);
    const res2 = await env.DB.prepare(`SELECT * FROM budget_items WHERE year = ? ORDER BY code ASC`).bind(y).all();
    results = res2.results || [];
  }

  return results.map((r) => ({
    year: r.year,
    code: r.code,
    codeLabel: r.code_label || '',
    category: r.category || '',
    amount: Number(r.amount) || 0,
    memo: r.memo || ''
  }));
}

async function getBudgetSummaryD1(env, year) {
  const y = parseInt(year, 10) || new Date().getFullYear();
  const budgetList = await getBudgetItemsD1(env, y);
  const { results: expenseRows } = await env.DB.prepare(
    `SELECT code, SUM(amount) as total_spent, COUNT(*) as count FROM receipts WHERE date LIKE ? GROUP BY code`
  ).bind(`${y}-%`).all();

  const spentMap = {};
  for (const r of expenseRows || []) {
    spentMap[r.code] = { spent: Number(r.total_spent) || 0, count: Number(r.count) || 0 };
  }

  const pendingMap = {};
  try {
    const { results: claimRows } = await env.DB.prepare(
      `SELECT items_json FROM claims WHERE fiscal_year = ? AND status IN ('PENDING_ACCOUNTANT', 'PENDING_DIRECTOR', 'PENDING_MINISTER', 'APPROVED') AND (ledger_synced_at IS NULL OR ledger_synced_at = '')`
    ).bind(y).all();
    for (const cr of claimRows || []) {
      let arr = [];
      try { arr = JSON.parse(cr.items_json || '[]'); } catch {}
      for (const it of arr) {
        if (it && it.code) pendingMap[it.code] = (pendingMap[it.code] || 0) + (Number(it.amount) || 0);
      }
    }
  } catch {}

  let totalBudget = 0;
  let totalSpent = 0;
  let totalPendingClaims = 0;
  const items = budgetList.map((b) => {
    const info = spentMap[b.code] || { spent: 0, count: 0 };
    const actualSpent = info.spent;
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
      receiptCount: info.count,
      memo: b.memo
    };
  });

  return {
    year: y,
    totalBudget,
    totalSpent,
    totalPendingClaims,
    totalRemaining: totalBudget - totalSpent,
    overallBurnRate: totalBudget > 0 ? Math.round((totalSpent / totalBudget) * 1000) / 10 : 0,
    items
  };
}

async function getMultiYearAnalyticsD1(env) {
  const [receiptsRes, budgetsRes, incomeRes] = await Promise.all([
    env.DB.prepare(`SELECT date, code, amount FROM receipts WHERE date IS NOT NULL AND length(date) >= 7`).all(),
    env.DB.prepare(`SELECT year, code, amount FROM budget_items`).all(),
    env.DB.prepare(`SELECT date, amount, is_in_kind FROM income_records WHERE date IS NOT NULL AND length(date) >= 4`).all()
  ]);

  const receipts = receiptsRes.results || [];
  const budgets = budgetsRes.results || [];
  const incomes = incomeRes.results || [];

  const yearSet = new Set();
  for (const r of receipts) {
    const y = parseInt(String(r.date).slice(0, 4), 10);
    if (y >= 2010 && y <= 2099) yearSet.add(y);
  }
  for (const b of budgets) {
    const y = parseInt(b.year, 10);
    if (y >= 2010 && y <= 2099) yearSet.add(y);
  }
  for (const inc of incomes) {
    const y = parseInt(String(inc.date).slice(0, 4), 10);
    if (y >= 2010 && y <= 2099) yearSet.add(y);
  }

  let years = Array.from(yearSet).sort((a, b) => a - b);
  if (years.length === 0) years = [new Date().getFullYear()];
  const numYears = years.length;
  const latestYear = years[numYears - 1];

  // Aggregations in memory (3 D1 reads total)
  const spentByYearCode = {};
  const spentByYear = {};
  const spentByMonth = Array(12).fill(0);
  for (const r of receipts) {
    const y = parseInt(String(r.date).slice(0, 4), 10);
    const m = parseInt(String(r.date).slice(5, 7), 10);
    const amt = Number(r.amount) || 0;
    spentByYear[y] = (spentByYear[y] || 0) + amt;
    spentByYearCode[`${y}:${r.code}`] = (spentByYearCode[`${y}:${r.code}`] || 0) + amt;
    if (m >= 1 && m <= 12) spentByMonth[m - 1] += amt;
  }

  const budgetByYearCode = {};
  const budgetByYear = {};
  for (const b of budgets) {
    const amt = Number(b.amount) || 0;
    budgetByYear[b.year] = (budgetByYear[b.year] || 0) + amt;
    budgetByYearCode[`${b.year}:${b.code}`] = amt;
  }

  const incomeByYear = {};
  for (const inc of incomes) {
    if (Number(inc.is_in_kind) === 0) {
      const y = parseInt(String(inc.date).slice(0, 4), 10);
      incomeByYear[y] = (incomeByYear[y] || 0) + (Number(inc.amount) || 0);
    }
  }

  const annualSummaries = years.map((y) => {
    const budget = budgetByYear[y] || 0;
    const spent = spentByYear[y] || 0;
    const income = incomeByYear[y] || 0;
    const burnRate = budget > 0 ? Math.round((spent / budget) * 1000) / 10 : 0;
    return { year: y, budget, spent, income, balance: income - spent, burnRate };
  });

  const categoryTrends = ALL_CHURCH_CODES.map((codeObj) => {
    const yearlySpent = {};
    const yearlyBudget = {};
    let sumSpent = 0;
    let sumBudget = 0;
    let yearsWithExpense = 0;
    for (const y of years) {
      const s = spentByYearCode[`${y}:${codeObj.code}`] || 0;
      const b = budgetByYearCode[`${y}:${codeObj.code}`] || 0;
      yearlySpent[y] = s;
      yearlyBudget[y] = b;
      sumSpent += s;
      sumBudget += b;
      if (s > 0) yearsWithExpense++;
    }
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

  const monthlySeasonality = spentByMonth.map((totalSpent, idx) => ({
    month: idx + 1,
    monthLabel: `${idx + 1}월`,
    totalSpent,
    avgSpent: Math.round(totalSpent / numYears)
  }));

  const totalMultiYearSpent = annualSummaries.reduce((a, x) => a + x.spent, 0);
  const totalMultiYearIncome = annualSummaries.reduce((a, x) => a + x.income, 0);
  const totalMultiYearBudget = annualSummaries.reduce((a, x) => a + x.budget, 0);
  const avgBurnRate = Math.round((annualSummaries.reduce((a, x) => a + x.burnRate, 0) / numYears) * 10) / 10;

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
      total7YearsSpent: totalMultiYearSpent,
      total7YearsIncome: totalMultiYearIncome,
      total7YearsBudget: totalMultiYearBudget,
      avgAnnualSpent: Math.round(totalMultiYearSpent / numYears),
      avgAnnualIncome: Math.round(totalMultiYearIncome / numYears),
      avgBurnRate,
      topCategories: categoryTrends.slice(0, 5),
      peakMonths: [...monthlySeasonality].sort((a, b) => b.totalSpent - a.totalSpent).slice(0, 3)
    }
  };
}

// ----------------------------------------------------
// Google Drive (GAS) Storage & AI OCR Helpers
// ----------------------------------------------------
async function uploadToGoogleDrive(env, { base64, mimeType, fileName, year }) {
  if (!env.GAS_BRIDGE_URL) return null;
  const res = await fetch(env.GAS_BRIDGE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'follow',
    body: JSON.stringify({
      secret: env.GAS_SECRET || '',
      action: 'upload',
      base64,
      mimeType: mimeType || 'image/webp',
      fileName,
      year
    })
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Google Drive upload failed');
  return data;
}

async function runGeminiOCR(env, config, base64, mimeType) {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY 환경변수가 설정되지 않았습니다.');
  const model = config.geminiModel || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: `${config.systemPrompt || DEFAULT_SYSTEM_PROMPT}\n\n이 영수증 이미지를 분석해서 JSON만 출력하세요.` },
            { inline_data: { mime_type: mimeType || 'image/webp', data: base64 } }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    })
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Gemini API 오류 (${res.status})`);
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  return extractJsonObject(rawText);
}

async function runOllamaOCR(config, base64) {
  const host = (config.ollamaHost || '').replace(/\/+$/, '');
  if (!host) throw new Error('Ollama 호스트 URL이 설정되지 않았습니다.');
  const res = await fetch(`${host}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.model || 'gemma4:latest',
      prompt: `${config.systemPrompt || DEFAULT_SYSTEM_PROMPT}\n\n이 영수증 이미지를 분석해서 JSON만 출력하세요.`,
      images: [base64],
      stream: false,
      format: 'json'
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `Ollama 오류 (${res.status})`);
  return extractJsonObject(data.response || '{}');
}

function extractJsonObject(raw) {
  const cleaned = String(raw).replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch {
        return {};
      }
    }
    return {};
  }
}

function base64ToUint8Array(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// ----------------------------------------------------
// Main Request Router
// ----------------------------------------------------
function findD1Binding(e) {
  if (!e) return null;
  if (e.DB && typeof e.DB.prepare === 'function') return e.DB;
  if (e.receipt_ledger_db && typeof e.receipt_ledger_db.prepare === 'function') return e.receipt_ledger_db;
  for (const v of Object.values(e)) {
    if (v && typeof v === 'object' && typeof v.prepare === 'function' && typeof v.batch === 'function') return v;
  }
  return null;
}

function isPastYear(val) {
  if (val === null || val === undefined || val === '') return false;
  const m = String(val).match(/\d{4}/);
  return m ? Number(m[0]) < new Date().getFullYear() : false;
}

function pastYearForbidden(label = '지난 연도') {
  return json({
    success: false,
    error: `${label} 데이터는 읽기 전용입니다. (현재 연도 ${new Date().getFullYear()}년 이상만 수정 가능)`
  }, 403);
}

export async function onRequest(context) {
  const { request } = context;
  const resolvedDb = findD1Binding(context.env);
  const env = resolvedDb && context.env && !context.env.DB
    ? { ...context.env, DB: resolvedDb }
    : context.env;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, '') || '/';
  const method = request.method.toUpperCase();

  // CORS preflight
  if (method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }

  // 1. Auth Endpoints (Public)
  const pinRequired = Boolean(env.APP_PIN && String(env.APP_PIN).trim().length > 0);
  const authSecret = env.AUTH_SECRET || env.APP_PIN || 'ledger-default-secret';

  if (path === '/auth/status' && method === 'GET') {
    const hasDb = Boolean(resolvedDb);
    if (!pinRequired) {
      return json({ authRequired: false, authenticated: true, serverless: true, hasDb });
    }
    const token = getBearerToken(request);
    const valid = await verifyToken(token, authSecret);
    return json({ authRequired: true, authenticated: valid, serverless: true, hasDb });
  }

  if (path === '/auth/login' && method === 'POST') {
    if (!pinRequired) {
      return json({ success: true, token: 'open' });
    }
    const body = await request.json().catch(() => ({}));
    if (String(body.pin || '').trim() !== String(env.APP_PIN).trim()) {
      return json({ success: false, error: 'PIN 비밀번호가 일치하지 않습니다.' }, 401);
    }
    const payload = JSON.stringify({ ok: true, exp: Date.now() + 1000 * 60 * 60 * 24 * 30 });
    const token = await signToken(payload, authSecret);
    return json(
      { success: true, token },
      200,
      { 'Set-Cookie': `ledger_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` }
    );
  }

  if (path === '/auth/logout' && method === 'POST') {
    return json({ success: true }, 200, { 'Set-Cookie': 'ledger_token=; Path=/; Max-Age=0' });
  }

  // 1-1. Kakao i OpenBuilder Chatbot Webhook (Public with optional KAKAO_WEBHOOK_SECRET)
  if (path === '/kakao/webhook' && method === 'POST') {
    const kakaoReply = (text, quickReplies = []) => json({
      version: '2.0',
      template: {
        outputs: [{ simpleText: { text } }],
        ...(quickReplies.length > 0 ? { quickReplies } : {})
      }
    });

    if (env.KAKAO_WEBHOOK_SECRET) {
      const supplied = url.searchParams.get('secret') || request.headers.get('x-kakao-secret') || '';
      if (supplied !== String(env.KAKAO_WEBHOOK_SECRET)) {
        return kakaoReply('인증되지 않은 웹훅 요청입니다.');
      }
    }

    try {
      const body = await request.json().catch(() => ({}));
      const utterance = String(body?.userRequest?.utterance || '').trim();
      const params = body?.action?.params || {};
      const detailParams = body?.action?.detailParams || {};

      // Extract image URL from Kakao OpenBuilder params or utterance
      let imageUrl = '';
      for (const candidate of [params.receipt_image, params.image, params.imageUrl, detailParams?.receipt_image?.origin, detailParams?.receipt_image?.value]) {
        if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate.trim())) {
          imageUrl = candidate.trim();
          break;
        }
        if (candidate && typeof candidate === 'object' && typeof candidate.url === 'string') {
          imageUrl = candidate.url;
          break;
        }
      }
      if (!imageUrl) {
        const urlMatch = utterance.match(/https?:\/\/[^\s"'<>]+/i);
        if (urlMatch) imageUrl = urlMatch[0];
      }

      const defaultQuick = [
        { label: '예산 현황', action: 'message', messageText: '예산' },
        { label: '사용법', action: 'message', messageText: '도움말' }
      ];

      // A. Receipt Image OCR + Save
      if (imageUrl) {
        const imgRes = await fetch(imageUrl);
        if (!imgRes.ok) return kakaoReply(`영수증 이미지를 불러오지 못했습니다. (HTTP ${imgRes.status})`, defaultQuick);
        const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
        const ab = await imgRes.arrayBuffer();
        const bytes = new Uint8Array(ab);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 8192) {
          bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        const base64 = btoa(bin);

        const cfg = await loadConfig(env);
        let parsed = {};
        let ocrError = '';
        try {
          parsed = (cfg.aiProvider || 'gemini') === 'ollama'
            ? await runOllamaOCR(cfg, base64)
            : await runGeminiOCR(env, cfg, base64, contentType);
        } catch (err) {
          ocrError = String(err.message || err);
        }

        const today = new Date().toISOString().split('T')[0];
        const recDate = parsed.date && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : today;
        if (isPastYear(recDate)) {
          return kakaoReply(`지난 연도(${recDate.slice(0, 4)}년) 영수증은 읽기 전용이므로 등록할 수 없습니다.`, defaultQuick);
        }

        let filePath = '';
        if (env.GAS_BRIDGE_URL) {
          try {
            const uploaded = await uploadToGoogleDrive(env, {
              base64,
              mimeType: contentType,
              fileName: `${recDate}_${Date.now()}_kakao.jpg`,
              year: recDate.slice(0, 4)
            });
            if (uploaded && uploaded.fileId) filePath = `/api/images/${uploaded.fileId}`;
          } catch {}
        }
        if (!filePath && base64) {
          await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS receipt_images (
              id TEXT PRIMARY KEY,
              mime_type TEXT DEFAULT 'image/webp',
              data_base64 TEXT NOT NULL,
              created_at TEXT
            )
          `).run();
          const imgId = `d1_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          await env.DB.prepare(
            `INSERT INTO receipt_images (id, mime_type, data_base64, created_at) VALUES (?, ?, ?, ?)`
          ).bind(imgId, contentType, base64, new Date().toISOString()).run();
          filePath = `/api/images/${imgId}`;
        }

        const inferred = inferChurchCode(parsed.merchant, parsed.items, parsed.memo);
        const amount = Number(String(parsed.amount || 0).replace(/[^0-9.-]/g, '')) || 0;
        const tax = Number(String(parsed.tax || 0).replace(/[^0-9.-]/g, '')) || 0;
        const supplyAmount = Number(String(parsed.supplyAmount || 0).replace(/[^0-9.-]/g, '')) || Math.max(0, amount - tax);
        const id = `kko_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const createdAt = new Date().toISOString();
        const senderKey = String(body?.userRequest?.user?.id || '');

        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS kakao_pending_receipts (
            id TEXT PRIMARY KEY, sender_key TEXT DEFAULT '', date TEXT, merchant TEXT, items TEXT,
            quantity INTEGER DEFAULT 1, amount INTEGER DEFAULT 0, tax INTEGER DEFAULT 0, supply_amount INTEGER DEFAULT 0,
            payment_method TEXT DEFAULT '카드', code TEXT DEFAULT 'H04', code_label TEXT DEFAULT '', memo TEXT DEFAULT '',
            file_path TEXT DEFAULT '', file_name TEXT DEFAULT '', status TEXT DEFAULT 'PENDING', created_at TEXT
          )
        `).run();

        await env.DB.prepare(
          `INSERT INTO kakao_pending_receipts (id, sender_key, date, merchant, items, quantity, amount, tax, supply_amount, payment_method, code, code_label, memo, file_path, file_name, status, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'kakao_receipt.jpg', 'PENDING', ?)`
        ).bind(
          id, senderKey, recDate, parsed.merchant || '카톡 영수증', parsed.items || '',
          amount, tax, supplyAmount, parsed.paymentMethod || '카드',
          inferred.code, inferred.label,
          ocrError ? `[카톡접수·OCR주의: ${ocrError}]` : '[카톡 접수]',
          filePath, createdAt
        ).run();

        return kakaoReply(
          `📩 유년부 회계 대기함에 접수되었습니다!\n• 날짜: ${recDate}\n• 가맹점: ${parsed.merchant || '미인식'}\n• 금액: ${amount.toLocaleString()}원\n• 예상과목: [${inferred.code}] ${inferred.label}${ocrError ? '\n⚠️ OCR 일부 보완 필요' : ''}\n\n👉 회계 확인 후 [OK] 시 장부에 반영됩니다: ${url.origin}`,
          defaultQuick
        );
      }

      // B. Budget Status Query
      if (/^(예산|잔액|현황|집행|결산)/.test(utterance)) {
        const curY = new Date().getFullYear();
        const summary = await getBudgetSummaryD1(env, curY);
        return kakaoReply(
          `📊 ${curY}년 유년부 예산 현황\n• 총 예산: ${summary.totalBudget.toLocaleString()}원\n• 실지출: ${summary.totalSpent.toLocaleString()}원 (${summary.overallBurnRate}%)\n• 청구대기: ${(summary.totalPendingClaims || 0).toLocaleString()}원\n• 잔여예산: ${summary.totalRemaining.toLocaleString()}원\n\n상세보기: ${url.origin}`,
          defaultQuick
        );
      }

      // C. Quick Text Expense Entry ("상호명 금액" e.g. "파리바게뜨 간식 25000")
      const quickMatch = utterance.match(/^(.+?)\s+([0-9,]+)\s*원?$/);
      if (quickMatch) {
        const desc = quickMatch[1].trim();
        const amount = Number(quickMatch[2].replace(/,/g, '')) || 0;
        if (amount > 0) {
          const today = new Date().toISOString().split('T')[0];
          const inferred = inferChurchCode(desc, desc, '');
          const sup = Math.round(amount / 1.1);
          const id = `kko_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          const senderKey = String(body?.userRequest?.user?.id || '');
          await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS kakao_pending_receipts (
              id TEXT PRIMARY KEY, sender_key TEXT DEFAULT '', date TEXT, merchant TEXT, items TEXT,
              quantity INTEGER DEFAULT 1, amount INTEGER DEFAULT 0, tax INTEGER DEFAULT 0, supply_amount INTEGER DEFAULT 0,
              payment_method TEXT DEFAULT '카드', code TEXT DEFAULT 'H04', code_label TEXT DEFAULT '', memo TEXT DEFAULT '',
              file_path TEXT DEFAULT '', file_name TEXT DEFAULT '', status TEXT DEFAULT 'PENDING', created_at TEXT
            )
          `).run();
          await env.DB.prepare(
            `INSERT INTO kakao_pending_receipts (id, sender_key, date, merchant, items, quantity, amount, tax, supply_amount, payment_method, code, code_label, memo, file_path, file_name, status, created_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, '카드', ?, ?, '[카톡 접수]', '', '', 'PENDING', ?)`
          ).bind(id, senderKey, today, desc, desc, amount, amount - sup, sup, inferred.code, inferred.label, new Date().toISOString()).run();

          return kakaoReply(
            `📩 유년부 회계 대기함에 접수되었습니다!\n• 날짜: ${today}\n• 내용: ${desc}\n• 금액: ${amount.toLocaleString()}원\n• 예상과목: [${inferred.code}] ${inferred.label}\n\n👉 회계 확인 후 [OK] 시 장부에 반영됩니다.`,
            defaultQuick
          );
        }
      }

      // D. Help / Default
      return kakaoReply(
        `📌 유년부 회계 카톡 연동 안내\n1. 영수증 사진 전송 → 회계 대기함 접수\n2. "간식 파리바게뜨 25000" 입력 → 회계 대기함 접수\n3. "예산" 입력 → 올해 예산·잔액 실시간 조회\n\n웹 장부(회계 OK 처리): ${url.origin}`,
        defaultQuick
      );
    } catch (err) {
      return kakaoReply(`처리 중 오류가 발생했습니다: ${err.message}`);
    }
  }

  // 2. Auth Guard for all other /api/* routes
  if (pinRequired) {
    const token = getBearerToken(request);
    const valid = await verifyToken(token, authSecret);
    if (!valid) {
      return json({ success: false, error: '인증이 필요합니다.', authRequired: true }, 401);
    }
  }

  // 3. Cached WebP Image Proxy (D1 fallback + Google Drive via GAS + Cloudflare Edge Cache)
  const imgMatch = path.match(/^\/images\/([A-Za-z0-9_-]+)$/);
  if (imgMatch && method === 'GET') {
    const fileId = imgMatch[1];
    const cache = caches.default;
    const cacheKey = new Request(`https://ledger-webp-cache.internal/images/${fileId}`, { method: 'GET' });
    const cached = await cache.match(cacheKey);
    if (cached) return cached;

    if (fileId.startsWith('d1_')) {
      try {
        const row = await env.DB.prepare(`SELECT mime_type, data_base64 FROM receipt_images WHERE id = ?`).bind(fileId).first();
        if (!row || !row.data_base64) return json({ error: 'Image not found' }, 404);
        const bytes = base64ToUint8Array(row.data_base64);
        const response = new Response(bytes, {
          status: 200,
          headers: {
            'Content-Type': row.mime_type || 'image/webp',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'Access-Control-Allow-Origin': '*'
          }
        });
        context.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      } catch (e) {
        return json({ error: 'Image fetch failed' }, 404);
      }
    }

    if (!env.GAS_BRIDGE_URL) {
      return json({ error: 'GAS_BRIDGE_URL not configured' }, 500);
    }

    const gasUrl = new URL(env.GAS_BRIDGE_URL);
    gasUrl.searchParams.set('action', 'get');
    gasUrl.searchParams.set('fileId', fileId);
    if (env.GAS_SECRET) gasUrl.searchParams.set('secret', env.GAS_SECRET);

    const gasRes = await fetch(gasUrl.toString(), { redirect: 'follow' });
    const gasJson = await gasRes.json();
    if (!gasJson.ok || !gasJson.base64) {
      return json({ error: gasJson.error || 'Image fetch failed' }, 404);
    }

    const bytes = base64ToUint8Array(gasJson.base64);
    const response = new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': gasJson.mimeType || 'image/webp',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Access-Control-Allow-Origin': '*'
      }
    });
    context.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  }

  try {
    // 4. Config & AI Status
    if (path === '/config' && method === 'GET') {
      const cfg = await loadConfig(env);
      return json({
        ...cfg,
        serverless: true,
        hasGeminiKey: Boolean(env.GEMINI_API_KEY),
        hasDriveBridge: Boolean(env.GAS_BRIDGE_URL)
      });
    }

    if (path === '/config' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const updated = await saveConfig(env, body);
      return json({ success: true, config: updated });
    }

    if (path === '/ollama/status' && method === 'GET') {
      const cfg = await loadConfig(env);
      if ((cfg.aiProvider || 'gemini') === 'gemini') {
        const hasKey = Boolean(env.GEMINI_API_KEY);
        return json({
          connected: hasKey,
          provider: 'gemini',
          host: 'Google Gemini API (Free Tier)',
          activeModel: cfg.geminiModel || 'gemini-2.5-flash',
          models: [
            { name: 'gemini-2.5-flash', size: 0, capabilities: ['vision'] },
            { name: 'gemini-2.0-flash', size: 0, capabilities: ['vision'] }
          ],
          hint: hasKey ? 'Gemini 무료 티어 연결됨' : 'Cloudflare 환경변수에 GEMINI_API_KEY를 등록하세요'
        });
      }
      // Ollama mode
      const host = (cfg.ollamaHost || '').replace(/\/+$/, '');
      if (!host) {
        return json({ connected: false, provider: 'ollama', host: '', activeModel: cfg.model, error: 'Ollama 호스트 미설정' });
      }
      try {
        const res = await fetch(`${host}/api/tags`);
        const data = await res.json();
        return json({ connected: true, provider: 'ollama', host, activeModel: cfg.model, models: data.models || [] });
      } catch (err) {
        return json({ connected: false, provider: 'ollama', host, activeModel: cfg.model, error: String(err.message || err) });
      }
    }

    // 5. Church Codes & Shared Fiscal Years
    if (path === '/years' && method === 'GET') {
      const curY = new Date().getFullYear();
      const { results } = await env.DB.prepare(`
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
      for (const r of results || []) {
        const y = parseInt(r.y, 10);
        if (y >= 2000 && y <= 2099) set.add(y);
      }
      const years = Array.from(set).sort((a, b) => b - a);
      return json({ years, latestYear: years[0] || curY });
    }
    const getMasterCodesD1 = async () => {
      try {
        const row = await env.DB.prepare(`SELECT value FROM app_settings WHERE key = 'master_codes'`).first();
        if (row && row.value) {
          const parsed = JSON.parse(row.value);
          return {
            expenseCodes: Array.isArray(parsed.expenseCodes) && parsed.expenseCodes.length > 0 ? parsed.expenseCodes : ALL_CHURCH_CODES,
            incomeCodes: Array.isArray(parsed.incomeCodes) && parsed.incomeCodes.length > 0 ? parsed.incomeCodes : ALL_INCOME_CODES,
            departments: Array.isArray(parsed.departments) && parsed.departments.length > 0 ? parsed.departments : DEFAULT_DEPARTMENTS
          };
        }
      } catch {}
      return { expenseCodes: ALL_CHURCH_CODES, incomeCodes: ALL_INCOME_CODES, departments: DEFAULT_DEPARTMENTS };
    };
    const getMasterPwD1 = async () => {
      try {
        const row = await env.DB.prepare(`SELECT value FROM app_settings WHERE key = 'master_code_password'`).first();
        return row && row.value ? String(row.value) : '';
      } catch { return ''; }
    };

    if (path === '/church/codes' && method === 'GET') {
      const { expenseCodes } = await getMasterCodesD1();
      return json(expenseCodes);
    }
    if (path === '/church/income-codes' && method === 'GET') {
      const { incomeCodes } = await getMasterCodesD1();
      return json(incomeCodes);
    }
    if (path === '/church/departments' && method === 'GET') {
      const { departments } = await getMasterCodesD1();
      return json(departments);
    }
    if (path === '/church/master/status' && method === 'GET') {
      const pw = await getMasterPwD1();
      return json({ success: true, passwordSet: Boolean(pw) });
    }
    const hashSecretD1 = async (plain) => {
      const s = String(plain || '').trim();
      if (!s) return '';
      if (s.startsWith('sha256$')) return s;
      const saltBytes = crypto.getRandomValues(new Uint8Array(12));
      const salt = Array.from(saltBytes).map(b => b.toString(16).padStart(2, '0')).join('');
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}:${s}`));
      const digest = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
      return `sha256$${salt}$${digest}`;
    };
    const verifySecretD1 = async (plain, stored) => {
      const s = String(plain || '').trim();
      const st = String(stored || '');
      if (!st) return false;
      if (st.startsWith('sha256$')) {
        const parts = st.split('$');
        if (parts.length !== 3) return false;
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${parts[1]}:${s}`));
        const digest = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
        if (digest.length !== parts[2].length) return false;
        let diff = 0;
        for (let i = 0; i < digest.length; i++) diff |= digest.charCodeAt(i) ^ parts[2].charCodeAt(i);
        return diff === 0;
      }
      return s === st;
    };

    if (path === '/church/master/verify' && method === 'POST') {
      const b = await request.json().catch(() => ({}));
      const pw = String(b.password || '').trim();
      const stored = await getMasterPwD1();
      if (!stored) {
        if (!b.setup || pw.length < 4) return json({ success: false, error: '최초 설정 시 4자리 이상 비밀번호를 입력해주세요.' }, 400);
        const hashed = await hashSecretD1(pw);
        await env.DB.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('master_code_password', ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=CURRENT_TIMESTAMP`).bind(hashed).run();
      } else if (!(await verifySecretD1(pw, stored))) {
        return json({ success: false, error: '마스터 코드 비밀번호가 일치하지 않습니다.' }, 403);
      }
      const codes = await getMasterCodesD1();
      return json({ success: true, ...codes });
    }
    if (path === '/church/master/codes' && method === 'POST') {
      const b = await request.json().catch(() => ({}));
      const pw = String(b.password || '').trim();
      const stored = await getMasterPwD1();
      if (!stored || !(await verifySecretD1(pw, stored))) return json({ success: false, error: '마스터 코드 비밀번호가 일치하지 않습니다.' }, 403);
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
      const expenseCodes = cleanList(b.expenseCodes);
      const incomeCodes = cleanList(b.incomeCodes);
      const existingMaster = await getMasterCodesD1();
      const departments = Array.isArray(b.departments) ? cleanDepts(b.departments) : existingMaster.departments;
      if (expenseCodes.length === 0 || incomeCodes.length === 0 || departments.length === 0) return json({ success: false, error: '지출·수입 코드 및 사역원/부서는 각각 최소 1개 이상 필요합니다.' }, 400);
      await env.DB.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('master_codes', ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=CURRENT_TIMESTAMP`).bind(JSON.stringify({ expenseCodes, incomeCodes, departments })).run();
      const newPw = String(b.newPassword || '').trim();
      if (newPw) {
        if (newPw.length < 4) return json({ success: false, error: '새 비밀번호는 4자리 이상이어야 합니다.' }, 400);
        const hashedNew = await hashSecretD1(newPw);
        await env.DB.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('master_code_password', ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=CURRENT_TIMESTAMP`).bind(hashedNew).run();
      }
      return json({ success: true, expenseCodes, incomeCodes, departments });
    }
    if (path === '/church/recommend-code' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      return json(inferChurchCode(body.merchant, body.items, body.memo));
    }

    // 6. Receipt Upload + OCR + Google Drive WebP Save
    if (path === '/receipts/parse' && method === 'POST') {
      const contentType = request.headers.get('Content-Type') || '';
      let base64 = '';
      let mimeType = 'image/webp';
      let fileName = `receipt_${Date.now()}.webp`;

      if (contentType.includes('application/json')) {
        const body = await request.json();
        base64 = String(body.imageBase64 || '').replace(/^data:[^;]+;base64,/, '');
        mimeType = body.mimeType || 'image/webp';
        fileName = body.fileName || fileName;
      } else if (contentType.includes('multipart/form-data')) {
        const form = await request.formData();
        const file = form.get('receipt');
        if (!file || typeof file === 'string') return json({ success: false, error: '파일이 없습니다.' }, 400);
        const buf = await file.arrayBuffer();
        base64 = await arrayBufferToBase64(buf);
        mimeType = file.type || 'image/webp';
        fileName = file.name || fileName;
      }

      if (!base64) return json({ success: false, error: '이미지 데이터가 비어 있습니다.' }, 400);

      const cfg = await loadConfig(env);
      let parsed = {};
      let ocrError = '';
      try {
        if ((cfg.aiProvider || 'gemini') === 'ollama') {
          parsed = await runOllamaOCR(cfg, base64);
        } else {
          parsed = await runGeminiOCR(env, cfg, base64, mimeType);
        }
      } catch (err) {
        ocrError = String(err.message || err);
      }

      const today = new Date().toISOString().split('T')[0];
      const recDate = parsed.date && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : today;
      const year = recDate.slice(0, 4);

      let filePath = '';
      let savedFileName = fileName;
      if (env.GAS_BRIDGE_URL) {
        try {
          const uploaded = await uploadToGoogleDrive(env, {
            base64,
            mimeType,
            fileName: `${recDate}_${Date.now()}_${fileName.replace(/\.[^.]+$/, '')}.webp`,
            year
          });
          if (uploaded && uploaded.fileId) {
            filePath = `/api/images/${uploaded.fileId}`;
            savedFileName = uploaded.fileName || savedFileName;
          }
        } catch (driveErr) {
          ocrError = ocrError ? `${ocrError} / Drive: ${driveErr.message}` : `Drive: ${driveErr.message}`;
        }
      }
      if (!filePath && base64) {
        try {
          await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS receipt_images (
              id TEXT PRIMARY KEY,
              mime_type TEXT DEFAULT 'image/webp',
              data_base64 TEXT NOT NULL,
              created_at TEXT
            )
          `).run();
          const imgId = `d1_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          await env.DB.prepare(
            `INSERT INTO receipt_images (id, mime_type, data_base64, created_at) VALUES (?, ?, ?, ?)`
          ).bind(imgId, mimeType || 'image/webp', base64, new Date().toISOString()).run();
          filePath = `/api/images/${imgId}`;
        } catch (d1ImgErr) {
          ocrError = ocrError ? `${ocrError} / ImgDB: ${d1ImgErr.message}` : `ImgDB: ${d1ImgErr.message}`;
        }
      }

      const inferred = inferChurchCode(parsed.merchant, parsed.items, parsed.memo);
      const id = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const amount = Number(String(parsed.amount || 0).replace(/[^0-9.-]/g, '')) || 0;
      const tax = Number(String(parsed.tax || 0).replace(/[^0-9.-]/g, '')) || 0;
      const supplyAmount = Number(String(parsed.supplyAmount || 0).replace(/[^0-9.-]/g, '')) || Math.max(0, amount - tax);
      const createdAt = new Date().toISOString();

      const record = {
        id,
        date: recDate,
        merchant: parsed.merchant || '미인식 거래처',
        items: parsed.items || '',
        quantity: 1,
        amount,
        tax,
        supplyAmount,
        paymentMethod: parsed.paymentMethod || '카드',
        code: inferred.code,
        codeLabel: inferred.label,
        memo: ocrError ? `[주의: ${ocrError}] ${parsed.memo || ''}`.trim() : (parsed.memo || ''),
        filePath,
        fileName: savedFileName,
        createdAt
      };

      await env.DB.prepare(
        `INSERT INTO receipts (id, date, merchant, items, quantity, amount, tax, supply_amount, payment_method, code, code_label, memo, file_path, file_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        record.id, record.date, record.merchant, record.items, record.quantity,
        record.amount, record.tax, record.supplyAmount, record.paymentMethod,
        record.code, record.codeLabel, record.memo, record.filePath, record.fileName, record.createdAt
      ).run();

      return json({ success: true, data: record });
    }

    // 7. Receipts CRUD
    if (path === '/receipts' && method === 'GET') {
      const yearParam = url.searchParams.get('year');
      const stmt = yearParam && /^\d{4}$/.test(yearParam)
        ? env.DB.prepare(`SELECT * FROM receipts WHERE date LIKE ? ORDER BY date ASC, created_at ASC`).bind(`${yearParam}-%`)
        : env.DB.prepare(`SELECT * FROM receipts ORDER BY date ASC, created_at ASC`);
      const { results } = await stmt.all();
      return json((results || []).map(mapReceiptRow));
    }

    if (path === '/receipts/manual' && method === 'POST') {
      const b = await request.json();
      const targetDate = b.date || new Date().toISOString().split('T')[0];
      if (isPastYear(targetDate)) return pastYearForbidden(`${targetDate.slice(0, 4)}년`);
      const id = b.id || `rec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const inferred = b.code ? { code: b.code, label: b.codeLabel || '' } : inferChurchCode(b.merchant, b.items, b.memo);
      const codeObj = ALL_CHURCH_CODES.find((c) => c.code === inferred.code);
      const record = {
        id,
        date: b.date || new Date().toISOString().split('T')[0],
        merchant: b.merchant || '',
        items: b.items || '',
        quantity: Number(b.quantity) || 1,
        amount: Number(b.amount) || 0,
        tax: Number(b.tax) || 0,
        supplyAmount: Number(b.supplyAmount) || 0,
        paymentMethod: b.paymentMethod || '카드',
        code: inferred.code,
        codeLabel: b.codeLabel || (codeObj ? codeObj.label : ''),
        memo: b.memo || '',
        filePath: b.filePath || '',
        fileName: b.fileName || '',
        createdAt: new Date().toISOString()
      };
      await env.DB.prepare(
        `INSERT INTO receipts (id, date, merchant, items, quantity, amount, tax, supply_amount, payment_method, code, code_label, memo, file_path, file_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        record.id, record.date, record.merchant, record.items, record.quantity,
        record.amount, record.tax, record.supplyAmount, record.paymentMethod,
        record.code, record.codeLabel, record.memo, record.filePath, record.fileName, record.createdAt
      ).run();
      return json({ success: true, record, data: record });
    }

    if (path === '/receipts/clear' && method === 'POST') {
      await env.DB.prepare(`DELETE FROM receipts`).run();
      return json({ success: true });
    }

    const receiptIdMatch = path.match(/^\/receipts\/([^/]+)$/);
    if (receiptIdMatch) {
      const id = decodeURIComponent(receiptIdMatch[1]);
      if (method === 'PUT') {
        const b = await request.json();
        const existing = await env.DB.prepare(`SELECT * FROM receipts WHERE id = ?`).bind(id).first();
        if (!existing) return json({ success: false, error: 'Not found' }, 404);
        if (isPastYear(existing.date) || isPastYear(b.date)) return pastYearForbidden();
        const merged = { ...mapReceiptRow(existing), ...b };
        if (b.code && !b.codeLabel) {
          const found = ALL_CHURCH_CODES.find((c) => c.code === b.code);
          if (found) merged.codeLabel = found.label;
        }
        await env.DB.prepare(
          `UPDATE receipts SET date=?, merchant=?, items=?, quantity=?, amount=?, tax=?, supply_amount=?, payment_method=?, code=?, code_label=?, memo=?, file_path=?, file_name=? WHERE id=?`
        ).bind(
          merged.date, merged.merchant, merged.items, Number(merged.quantity) || 1,
          Number(merged.amount) || 0, Number(merged.tax) || 0, Number(merged.supplyAmount) || 0,
          merged.paymentMethod, merged.code, merged.codeLabel, merged.memo,
          merged.filePath, merged.fileName, id
        ).run();
        return json({ success: true, record: merged, data: merged });
      }
      if (method === 'DELETE') {
        const existing = await env.DB.prepare(`SELECT date FROM receipts WHERE id = ?`).bind(id).first();
        if (existing && isPastYear(existing.date)) return pastYearForbidden();
        await env.DB.prepare(`DELETE FROM receipts WHERE id = ?`).bind(id).run();
        return json({ success: true });
      }
    }

    // 7-1. Kakao Pending Receipt Queue (회계 확인 후 OK 시 정식 장부 반영)
    const ensureKakaoPendingTableD1 = async () => {
      await env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS kakao_pending_receipts (
          id TEXT PRIMARY KEY, sender_key TEXT DEFAULT '', date TEXT, merchant TEXT, items TEXT,
          quantity INTEGER DEFAULT 1, amount INTEGER DEFAULT 0, tax INTEGER DEFAULT 0, supply_amount INTEGER DEFAULT 0,
          payment_method TEXT DEFAULT '카드', code TEXT DEFAULT 'H04', code_label TEXT DEFAULT '', memo TEXT DEFAULT '',
          file_path TEXT DEFAULT '', file_name TEXT DEFAULT '', status TEXT DEFAULT 'PENDING', created_at TEXT
        )
      `).run();
    };

    if (path === '/kakao/pending' && method === 'GET') {
      await ensureKakaoPendingTableD1();
      const { results } = await env.DB.prepare(`SELECT * FROM kakao_pending_receipts WHERE status = 'PENDING' ORDER BY created_at DESC`).all();
      return json({
        success: true,
        data: (results || []).map(r => ({
          id: r.id, senderKey: r.sender_key || '', date: r.date || '', merchant: r.merchant || '',
          items: r.items || '', quantity: Number(r.quantity) || 1, amount: Number(r.amount) || 0,
          tax: Number(r.tax) || 0, supplyAmount: Number(r.supply_amount) || 0,
          paymentMethod: r.payment_method || '카드', code: r.code || 'H04', codeLabel: r.code_label || '',
          memo: r.memo || '', filePath: r.file_path || '', fileName: r.file_name || '',
          status: r.status || 'PENDING', createdAt: r.created_at || ''
        }))
      });
    }

    const kakaoPendingMatch = path.match(/^\/kakao\/pending\/([^/]+)\/(approve|reject)$/);
    if (kakaoPendingMatch && method === 'POST') {
      await ensureKakaoPendingTableD1();
      const id = decodeURIComponent(kakaoPendingMatch[1]);
      const action = kakaoPendingMatch[2];
      const existing = await env.DB.prepare(`SELECT * FROM kakao_pending_receipts WHERE id = ?`).bind(id).first();
      if (!existing) return json({ success: false, error: '대기 항목을 찾을 수 없습니다.' }, 404);

      if (action === 'reject') {
        await env.DB.prepare(`UPDATE kakao_pending_receipts SET status = 'REJECTED' WHERE id = ?`).bind(id).run();
        return json({ success: true });
      }
      if (existing.status !== 'PENDING') return json({ success: false, error: '이미 처리된 항목입니다.' }, 400);

      const b = await request.json().catch(() => ({}));
      const finalDate = b.date || existing.date || new Date().toISOString().split('T')[0];
      if (isPastYear(finalDate)) return pastYearForbidden(`${finalDate.slice(0, 4)}년`);

      const amount = b.amount !== undefined ? Number(b.amount) : Number(existing.amount) || 0;
      const supplyAmount = Math.round(amount / 1.1);
      const tax = amount - supplyAmount;
      const code = b.code || existing.code || 'H04';
      const foundCode = ALL_CHURCH_CODES.find(c => c.code === code);
      const recId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const now = new Date().toISOString();

      await env.DB.prepare(
        `INSERT INTO receipts (id, date, merchant, items, quantity, amount, tax, supply_amount, payment_method, code, code_label, memo, file_path, file_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        recId, finalDate,
        b.merchant !== undefined ? b.merchant : (existing.merchant || ''),
        b.items !== undefined ? b.items : (existing.items || ''),
        b.quantity !== undefined ? Number(b.quantity) : (Number(existing.quantity) || 1),
        amount, tax, supplyAmount,
        b.paymentMethod || existing.payment_method || '카드',
        code, b.codeLabel || (foundCode ? foundCode.label : (existing.code_label || '')),
        b.memo !== undefined ? b.memo : (existing.memo || ''),
        existing.file_path || '', existing.file_name || '', now
      ).run();

      await env.DB.prepare(`UPDATE kakao_pending_receipts SET status = 'APPROVED' WHERE id = ?`).bind(id).run();
      const inserted = await env.DB.prepare(`SELECT * FROM receipts WHERE id = ?`).bind(recId).first();
      return json({ success: true, record: mapReceiptRow(inserted) });
    }

    // 8. Budget & Simulation
    if (path === '/budget/apply-plan' && method === 'POST') {
      const { year, nextYear, items } = await request.json();
      const y = parseInt(year || nextYear, 10) || new Date().getFullYear() + 1;
      if (isPastYear(y)) return pastYearForbidden(`${y}년`);
      const stmts = (items || []).map((item) => {
        const amt = item.amount !== undefined ? item.amount : (item.proposedAmount || 0);
        return env.DB.prepare(
          `INSERT INTO budget_items (year, code, code_label, category, amount, memo) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(year, code) DO UPDATE SET amount=excluded.amount, memo=excluded.memo, code_label=excluded.code_label, category=excluded.category`
        ).bind(y, item.code, item.codeLabel || '', item.category || '', Number(amt) || 0, item.memo || '');
      });
      if (stmts.length > 0) await env.DB.batch(stmts);
      const saved = await getBudgetItemsD1(env, y);
      return json({ success: true, year: y, items: saved });
    }

    const simMatch = path.match(/^\/budget\/simulate\/(\d{4})$/);
    if (simMatch && method === 'GET') {
      const curY = parseInt(simMatch[1], 10);
      const rate = Number(url.searchParams.get('growthRate') || 0);
      const summary = await getBudgetSummaryD1(env, curY);
      let simulatedTotal = 0;
      let currentTotalBudget = 0;
      let currentTotalSpent = 0;
      const items = summary.items.map((item) => {
        currentTotalBudget += item.budgetAmount;
        currentTotalSpent += item.actualSpent;
        let proposedAmount = item.budgetAmount;
        let memo = '';
        if (item.actualSpent > 0) {
          proposedAmount = Math.ceil((item.actualSpent * (1 + rate / 100)) / 1000) * 1000;
          memo = `실집행(${item.actualSpent.toLocaleString()}원) + ${rate}%`;
        } else {
          proposedAmount = Math.ceil((item.budgetAmount * (1 + rate / 100)) / 1000) * 1000;
          memo = rate !== 0 ? `기존예산 + ${rate}%` : '기존예산 유지';
        }
        const diff = proposedAmount - item.budgetAmount;
        const pctChange = item.budgetAmount > 0 ? Math.round((diff / item.budgetAmount) * 1000) / 10 : 0;
        simulatedTotal += proposedAmount;
        return {
          nextYear: curY + 1,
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
      return json({
        currentYear: curY,
        nextYear: curY + 1,
        growthRate: rate,
        currentTotalBudget,
        currentTotalSpent,
        simulatedTotal,
        diffTotal: simulatedTotal - currentTotalBudget,
        items
      });
    }

    const budgetYearMatch = path.match(/^\/budget\/(\d{4})$/);
    if (budgetYearMatch) {
      const y = parseInt(budgetYearMatch[1], 10);
      if (method === 'GET') {
        const summary = await getBudgetSummaryD1(env, y);
        return json(summary);
      }
      if (method === 'POST') {
        if (isPastYear(y)) return pastYearForbidden(`${y}년`);
        const body = await request.json();
        const items = Array.isArray(body) ? body : (body.items || []);
        const stmts = items.map((item) => {
          const amt = item.amount !== undefined ? item.amount : (item.budgetAmount !== undefined ? item.budgetAmount : item.proposedAmount);
          return env.DB.prepare(
            `INSERT INTO budget_items (year, code, code_label, category, amount, memo) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(year, code) DO UPDATE SET amount=excluded.amount, memo=excluded.memo, code_label=excluded.code_label, category=excluded.category`
          ).bind(y, item.code, item.codeLabel || '', item.category || '', Number(amt) || 0, item.memo || '');
        });
        if (stmts.length > 0) await env.DB.batch(stmts);
        const saved = await getBudgetItemsD1(env, y);
        return json({ success: true, items: saved });
      }
    }

    // 9. Multi-Year Analytics
    if (path === '/analytics/multi-year' && method === 'GET') {
      const data = await getMultiYearAnalyticsD1(env);
      return json(data);
    }

    // 10. Income CRUD
    if (path === '/income' && method === 'GET') {
      const yearParam = url.searchParams.get('year');
      const stmt = yearParam && /^\d{4}$/.test(yearParam)
        ? env.DB.prepare(`SELECT * FROM income_records WHERE date LIKE ? ORDER BY date ASC, created_at ASC`).bind(`${yearParam}-%`)
        : env.DB.prepare(`SELECT * FROM income_records ORDER BY date ASC, created_at ASC`);
      const { results } = await stmt.all();
      const filtered = (results || []).map(mapIncomeRow);
      let cashTotal = 0;
      let inKindCount = 0;
      let inKindEstimatedTotal = 0;
      for (const r of filtered) {
        if (r.isInKind) {
          inKindCount += r.quantity || 1;
          inKindEstimatedTotal += r.amount || 0;
        } else {
          cashTotal += r.amount || 0;
        }
      }
      return json({
        year: yearParam || 'ALL',
        cashTotal,
        inKindCount,
        inKindEstimatedTotal,
        totalRecords: filtered.length,
        records: filtered
      });
    }

    if (path === '/income' && method === 'POST') {
      const b = await request.json();
      const targetDate = b.date || new Date().toISOString().split('T')[0];
      if (isPastYear(targetDate)) return pastYearForbidden(`${targetDate.slice(0, 4)}년`);
      const id = b.id || `inc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const codeObj = ALL_INCOME_CODES.find((c) => c.code === b.code);
      const record = {
        id,
        date: b.date || new Date().toISOString().split('T')[0],
        code: b.code || 'A01',
        codeLabel: b.codeLabel || (codeObj ? codeObj.label : ''),
        donator: b.donator || '',
        itemName: b.itemName || '',
        quantity: Number(b.quantity) || 1,
        amount: Number(b.amount) || 0,
        isInKind: Boolean(b.isInKind),
        memo: b.memo || '',
        createdAt: new Date().toISOString()
      };
      await env.DB.prepare(
        `INSERT INTO income_records (id, date, code, code_label, donator, item_name, quantity, amount, is_in_kind, memo, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        record.id, record.date, record.code, record.codeLabel, record.donator,
        record.itemName, record.quantity, record.amount, record.isInKind ? 1 : 0,
        record.memo, record.createdAt
      ).run();
      return json({ success: true, record, data: record });
    }

    const incomeIdMatch = path.match(/^\/income\/([^/]+)$/);
    if (incomeIdMatch) {
      const id = decodeURIComponent(incomeIdMatch[1]);
      if (method === 'PUT') {
        const b = await request.json();
        const existing = await env.DB.prepare(`SELECT * FROM income_records WHERE id = ?`).bind(id).first();
        if (!existing) return json({ success: false, error: 'Not found' }, 404);
        if (isPastYear(existing.date) || isPastYear(b.date)) return pastYearForbidden();
        const merged = { ...mapIncomeRow(existing), ...b };
        await env.DB.prepare(
          `UPDATE income_records SET date=?, code=?, code_label=?, donator=?, item_name=?, quantity=?, amount=?, is_in_kind=?, memo=? WHERE id=?`
        ).bind(
          merged.date, merged.code, merged.codeLabel, merged.donator, merged.itemName,
          Number(merged.quantity) || 1, Number(merged.amount) || 0, merged.isInKind ? 1 : 0,
          merged.memo, id
        ).run();
        return json({ success: true, record: merged, data: merged });
      }
      if (method === 'DELETE') {
        const existing = await env.DB.prepare(`SELECT date FROM income_records WHERE id = ?`).bind(id).first();
        if (existing && isPastYear(existing.date)) return pastYearForbidden();
        await env.DB.prepare(`DELETE FROM income_records WHERE id = ?`).bind(id).run();
        return json({ success: true });
      }
    }

    // 11. Backup & Restore
    if (path === '/backup' && method === 'GET') {
      const [rRes, bRes, iRes] = await Promise.all([
        env.DB.prepare(`SELECT * FROM receipts`).all(),
        env.DB.prepare(`SELECT * FROM budget_items`).all(),
        env.DB.prepare(`SELECT * FROM income_records`).all()
      ]);
      return json({
        exportedAt: new Date().toISOString(),
        version: '2.0-serverless',
        receipts: (rRes.results || []).map(mapReceiptRow),
        budgets: bRes.results || [],
        income: (iRes.results || []).map(mapIncomeRow)
      });
    }

    if (path === '/restore' && method === 'POST') {
      const backup = await request.json();
      const stmts = [];
      if (Array.isArray(backup.receipts)) {
        stmts.push(env.DB.prepare(`DELETE FROM receipts`));
        for (const r of backup.receipts) {
          stmts.push(
            env.DB.prepare(
              `INSERT OR REPLACE INTO receipts (id, date, merchant, items, quantity, amount, tax, supply_amount, payment_method, code, code_label, memo, file_path, file_name, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              r.id, r.date || '', r.merchant || '', r.items || '', Number(r.quantity) || 1,
              Number(r.amount) || 0, Number(r.tax) || 0, Number(r.supplyAmount ?? r.supply_amount) || 0,
              r.paymentMethod || r.payment_method || '카드', r.code || 'H04', r.codeLabel || r.code_label || '',
              r.memo || '', r.filePath || r.file_path || '', r.fileName || r.file_name || '', r.createdAt || r.created_at || ''
            )
          );
        }
      }
      if (Array.isArray(backup.budgets)) {
        stmts.push(env.DB.prepare(`DELETE FROM budget_items`));
        for (const b of backup.budgets) {
          stmts.push(
            env.DB.prepare(
              `INSERT OR REPLACE INTO budget_items (year, code, code_label, category, amount, memo) VALUES (?, ?, ?, ?, ?, ?)`
            ).bind(b.year, b.code, b.codeLabel || b.code_label || '', b.category || '', Number(b.amount) || 0, b.memo || '')
          );
        }
      }
      if (Array.isArray(backup.income)) {
        stmts.push(env.DB.prepare(`DELETE FROM income_records`));
        for (const inc of backup.income) {
          stmts.push(
            env.DB.prepare(
              `INSERT OR REPLACE INTO income_records (id, date, code, code_label, donator, item_name, quantity, amount, is_in_kind, memo, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              inc.id, inc.date || '', inc.code || 'A01', inc.codeLabel || inc.code_label || '',
              inc.donator || '', inc.itemName || inc.item_name || '', Number(inc.quantity) || 1,
              Number(inc.amount) || 0, (inc.isInKind || inc.is_in_kind) ? 1 : 0,
              inc.memo || '', inc.createdAt || inc.created_at || ''
            )
          );
        }
      }
      if (stmts.length > 0) await env.DB.batch(stmts);
      return json({ success: true });
    }

    // 12. Weekly Bulletins Archive & Recap
    if (path === '/bulletins' && method === 'GET') {
      const yearFilter = url.searchParams.get('year');
      const q = (url.searchParams.get('q') || '').trim();
      let sql = `SELECT * FROM bulletins WHERE 1=1`;
      const binds = [];
      if (yearFilter && /^\d{4}$/.test(yearFilter)) {
        sql += ` AND bulletin_date LIKE ?`;
        binds.push(`${yearFilter}-%`);
      }
      if (q) {
        sql += ` AND (sermon_title LIKE ? OR scripture LIKE ? OR this_week_activity LIKE ? OR announcements LIKE ? OR raw_text LIKE ?)`;
        const like = `%${q}%`;
        binds.push(like, like, like, like, like);
      }
      sql += ` ORDER BY bulletin_date DESC, created_at DESC`;
      const stmt = binds.length > 0 ? env.DB.prepare(sql).bind(...binds) : env.DB.prepare(sql);
      const { results } = await stmt.all();
      return json({ success: true, data: (results || []).map(mapBulletinRow) });
    }

    if (path === '/bulletins' && method === 'POST') {
      const b = await request.json();
      const id = b.id || `bul_${b.bulletinDate || Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const record = {
        id,
        bulletinDate: b.bulletinDate || new Date().toISOString().split('T')[0],
        issueNo: b.issueNo || '',
        fileName: b.fileName || '',
        sermonTitle: b.sermonTitle || '',
        scripture: b.scripture || '',
        preacher: b.preacher || '',
        thisWeekActivity: b.thisWeekActivity || '',
        nextWeekActivity: b.nextWeekActivity || '',
        announcements: b.announcements || '',
        memoryVerse: b.memoryVerse || '',
        sundayOffering: Number(b.sundayOffering) || 0,
        thanksOffering: Number(b.thanksOffering) || 0,
        totalOffering: Number(b.totalOffering) || 0,
        totalEnrolled: Number(b.totalEnrolled) || 0,
        totalAttendance: Number(b.totalAttendance) || 0,
        totalScore: Number(b.totalScore) || 0,
        classStats: Array.isArray(b.classStats) ? b.classStats : [],
        rawText: b.rawText || '',
        createdAt: new Date().toISOString()
      };
      await env.DB.prepare(
        `INSERT OR REPLACE INTO bulletins
         (id, bulletin_date, issue_no, file_name, sermon_title, scripture, preacher, this_week_activity, next_week_activity, announcements, memory_verse, sunday_offering, thanks_offering, total_offering, total_enrolled, total_attendance, total_score, class_stats_json, raw_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        record.id, record.bulletinDate, record.issueNo, record.fileName,
        record.sermonTitle, record.scripture, record.preacher,
        record.thisWeekActivity, record.nextWeekActivity, record.announcements, record.memoryVerse,
        record.sundayOffering, record.thanksOffering, record.totalOffering,
        record.totalEnrolled, record.totalAttendance, record.totalScore, JSON.stringify(record.classStats),
        record.rawText, record.createdAt
      ).run();
      return json({ success: true, data: record });
    }

    if (path === '/bulletins/parse-ai' && method === 'POST') {
      const b = await request.json().catch(() => ({}));
      const rawText = String(b.rawText || '').trim();
      const fileName = String(b.fileName || '').trim();
      if (!rawText) return json({ success: false, error: 'rawText가 필요합니다.' }, 400);

      const cfg = await loadConfig(env);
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

      try {
        const txt = await runTextAI(env, cfg, prompt);
        const match = String(txt || '').match(/\{[\s\S]*\}/);
        if (!match) throw new Error('AI 응답에서 JSON을 추출하지 못했습니다.');
        return json({ success: true, data: JSON.parse(match[0]) });
      } catch (aiErr) {
        return json({ success: false, error: aiErr.message }, 502);
      }
    }

    if (path === '/bulletins/recap' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const year = parseInt(body.year, 10) || new Date().getFullYear();
      const startMonth = Math.max(1, Math.min(12, parseInt(body.startMonth, 10) || 1));
      const endMonth = Math.max(startMonth, Math.min(12, parseInt(body.endMonth, 10) || 12));
      const startDate = `${year}-${String(startMonth).padStart(2, '0')}-01`;
      const endDate = `${year}-${String(endMonth).padStart(2, '0')}-31`;

      const [bulRes, expRes] = await Promise.all([
        env.DB.prepare(`SELECT * FROM bulletins WHERE bulletin_date >= ? AND bulletin_date <= ? ORDER BY bulletin_date ASC`).bind(startDate, endDate).all(),
        env.DB.prepare(`SELECT date, code, code_label, merchant, items, amount FROM receipts WHERE date >= ? AND date <= ? ORDER BY date ASC`).bind(startDate, endDate).all()
      ]);

      const bulletins = (bulRes.results || []).map(mapBulletinRow);
      const expenses = expRes.results || [];

      const count = bulletins.length;
      const sumSunday = bulletins.reduce((a, b) => a + b.sundayOffering, 0);
      const sumThanks = bulletins.reduce((a, b) => a + b.thanksOffering, 0);
      const sumOffering = bulletins.reduce((a, b) => a + b.totalOffering, 0);
      const withAtt = bulletins.filter((b) => b.totalAttendance > 0);
      const avgAttendance = withAtt.length ? Math.round((withAtt.reduce((a, b) => a + b.totalAttendance, 0) / withAtt.length) * 10) / 10 : 0;
      const avgEnrolled = withAtt.length ? Math.round((withAtt.reduce((a, b) => a + b.totalEnrolled, 0) / withAtt.length) * 10) / 10 : 0;
      const totalPeriodExpense = expenses.reduce((a, e) => a + (Number(e.amount) || 0), 0);
      const sumTotalScore = bulletins.reduce((a, b) => a + (Number(b.totalScore) || 0), 0);

      // Aggregate per-class attendance & score totals across the selected period
      const classMap = new Map();
      for (const b of bulletins) {
        for (const c of (b.classStats || [])) {
          const key = `${c.grade || ''}::${c.className || ''}`;
          if (!classMap.has(key)) {
            classMap.set(key, {
              grade: c.grade || '',
              className: c.className || '',
              teacher: c.teacher || '',
              weeks: 0,
              totalEnrolled: 0,
              totalAttendance: 0,
              totalScore: 0,
              perfectWeeks: 0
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

      const timeline = bulletins.map((b) => ({
        date: b.bulletinDate,
        issueNo: b.issueNo,
        sermonTitle: b.sermonTitle,
        scripture: b.scripture,
        activity: b.thisWeekActivity,
        attendance: b.totalAttendance,
        enrolled: b.totalEnrolled,
        offering: b.totalOffering,
        score: b.totalScore
      }));

      let aiSummary = '';
      if (body.generateAiSummary && count > 0) {
        const cfg = await loadConfig(env);
        const digest = bulletins.map((b) =>
          `- [${b.bulletinDate}] 설교: "${b.sermonTitle}" (${b.scripture}, ${b.preacher}) | 활동: ${b.thisWeekActivity || '-'} | 출석: ${b.totalAttendance}/${b.totalEnrolled} | 헌금: ${b.totalOffering.toLocaleString()}원 | 광고: ${(b.announcements || '').replace(/\n/g, ' / ').slice(0, 180)}`
        ).join('\n');
        const prompt = `당신은 교회 유년부 사역 결산 보고서 작성 도우미입니다.
아래 ${year}년 ${startMonth}월~${endMonth}월 주보 아카이브 데이터(${count}주치)와 동일 기간 회계 지출 합계(${totalPeriodExpense.toLocaleString()}원, ${expenses.length}건)를 바탕으로 깔끔한 한국어 마크다운 사역 Recap 보고서를 작성해 주세요.

구성 항목:
1. 기간 핵심 요약 (3줄 이내)
2. 주요 사역 및 행사 타임라인
3. 말씀·교육 흐름 요약 (설교 주제 및 암송 흐름)
4. 출석·헌금 및 재정 집행 인사이트
5. 다음 기간 사역 제안 (2~3가지)

주보 데이터:
${digest}`;
        try {
          aiSummary = await runTextAI(env, cfg, prompt);
        } catch (aiErr) {
          aiSummary = `⚠️ AI 리캡 생성 실패: ${aiErr.message}`;
        }
      }

      return json({
        success: true,
        data: {
          year,
          startMonth,
          endMonth,
          bulletinCount: count,
          avgAttendance,
          avgEnrolled,
          sumSundayOffering: sumSunday,
          sumThanksOffering: sumThanks,
          sumTotalOffering: sumOffering,
          sumTotalScore,
          classTotals,
          periodExpenseTotal: totalPeriodExpense,
          periodExpenseCount: expenses.length,
          timeline,
          aiSummary
        }
      });
    }

    const bulIdMatch = path.match(/^\/bulletins\/([^/]+)$/);
    if (bulIdMatch && method === 'DELETE') {
      const id = decodeURIComponent(bulIdMatch[1]);
      await env.DB.prepare(`DELETE FROM bulletins WHERE id = ?`).bind(id).run();
      return json({ success: true });
    }

    // 13. Payment Claims & 3-Step Electronic Approval (청구서 & 전자결재)
    const ensureClaimsTableD1 = async () => {
      await env.DB.prepare(`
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
        )
      `).run();
      try { await env.DB.prepare(`ALTER TABLE claims ADD COLUMN accountant_signature TEXT DEFAULT ''`).run(); } catch {}
      try { await env.DB.prepare(`ALTER TABLE claims ADD COLUMN director_signature TEXT DEFAULT ''`).run(); } catch {}
      try { await env.DB.prepare(`ALTER TABLE claims ADD COLUMN minister_signature TEXT DEFAULT ''`).run(); } catch {}
      try { await env.DB.prepare(`ALTER TABLE claims ADD COLUMN ledger_synced_at TEXT DEFAULT ''`).run(); } catch {}
      try { await env.DB.prepare(`ALTER TABLE claims ADD COLUMN synced_income_id TEXT DEFAULT ''`).run(); } catch {}
    };
    const mapClaimD1 = (r) => {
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
    };

    const loadApprovalPinsD1 = async () => {
      try {
        const row = await env.DB.prepare(`SELECT value FROM app_settings WHERE key = 'approval_pins'`).first();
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
    };

    if (path === '/claims/pins' && method === 'GET') {
      const pins = await loadApprovalPinsD1();
      return json({
        success: true,
        data: {
          accountantSet: Boolean(pins.accountantPin),
          directorSet: Boolean(pins.directorPin),
          ministerSet: Boolean(pins.ministerPin)
        }
      });
    }

    if (path === '/claims/pins' && method === 'POST') {
      const b = await request.json();
      const current = await loadApprovalPinsD1();
      const next = {
        accountantPin: b.accountantPin !== undefined ? await hashSecretD1(b.accountantPin) : current.accountantPin,
        directorPin: b.directorPin !== undefined ? await hashSecretD1(b.directorPin) : current.directorPin,
        ministerPin: b.ministerPin !== undefined ? await hashSecretD1(b.ministerPin) : current.ministerPin
      };
      await env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('approval_pins', ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
      ).bind(JSON.stringify(next)).run();
      return json({
        success: true,
        data: {
          accountantSet: Boolean(next.accountantPin),
          directorSet: Boolean(next.directorPin),
          ministerSet: Boolean(next.ministerPin)
        }
      });
    }

    if (path === '/claims' && method === 'GET') {
      await ensureClaimsTableD1();
      const year = url.searchParams.get('year');
      const stmt = year && /^\d{4}$/.test(year)
        ? env.DB.prepare(`SELECT * FROM claims WHERE fiscal_year = ? ORDER BY claim_date DESC, created_at DESC`).bind(Number(year))
        : env.DB.prepare(`SELECT * FROM claims ORDER BY claim_date DESC, created_at DESC`);
      const { results } = await stmt.all();
      return json({ success: true, data: (results || []).map(mapClaimD1) });
    }

    if (path === '/claims' && method === 'POST') {
      await ensureClaimsTableD1();
      const b = await request.json();
      const now = new Date().toISOString();
      const claimDate = b.claimDate || now.split('T')[0];
      const fiscalYear = Number(b.fiscalYear) || Number(String(claimDate).slice(0, 4)) || new Date().getFullYear();
      if (isPastYear(fiscalYear) || isPastYear(claimDate)) return pastYearForbidden(`${fiscalYear}년`);
      const items = Array.isArray(b.items) ? b.items : [];
      const totalAmount = items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
      const id = b.id || `clm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      await env.DB.prepare(`
        INSERT INTO claims (
          id, fiscal_year, claim_date, receipt_date, department_group, department_name, department_type,
          disbursement_officer, bank_name, bank_account, total_amount, items_json, status,
          accountant_name, accountant_approved_at, director_name, director_approved_at,
          minister_name, minister_approved_at, reject_reason, memo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        id, fiscalYear, claimDate, b.receiptDate || '',
        b.departmentGroup || '교육', b.departmentName || '유년', b.departmentType || '부',
        b.disbursementOfficer || '', b.bankName || '', b.bankAccount || '',
        totalAmount, JSON.stringify(items), b.status || 'DRAFT',
        b.accountantName || '', b.accountantApprovedAt || '',
        b.directorName || '', b.directorApprovedAt || '',
        b.ministerName || '', b.ministerApprovedAt || '',
        b.rejectReason || '', b.memo || '', now, now
      ).run();
      const created = await env.DB.prepare(`SELECT * FROM claims WHERE id = ?`).bind(id).first();
      return json({ success: true, data: mapClaimD1(created) });
    }

    const ensureSignLinksTableD1 = async () => {
      await env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS claim_sign_links (
          token TEXT PRIMARY KEY,
          claim_id TEXT NOT NULL,
          role TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          used_at TEXT DEFAULT '',
          created_at TEXT NOT NULL
        )
      `).run();
    };

    const applyClaimActionD1 = async (id, existing, action, b) => {
      const now = new Date().toISOString();
      const pins = await loadApprovalPinsD1();
      let merged = { ...existing };
      if (action === 'approve') {
        const name = String(b.signerName || '').trim() || '자필서명';
        const sig = String(b.signatureData || '').trim();
        if (b.role !== 'submit' && !/^data:image\/(png|jpeg|webp);base64,/.test(sig)) {
          return { error: json({ success: false, error: '자필 서명을 입력해주세요.' }, 400) };
        }
        const requiredPin = b.role === 'accountant' ? pins.accountantPin
          : b.role === 'director' ? pins.directorPin
          : b.role === 'minister' ? pins.ministerPin
          : '';
        if (requiredPin && !(await verifySecretD1(b.pin, requiredPin))) {
          return { error: json({ success: false, error: '결재자 PIN이 일치하지 않습니다.' }, 403) };
        }
        if (b.role === 'submit') { merged.status = 'PENDING_ACCOUNTANT'; merged.rejectReason = ''; }
        else if (b.role === 'accountant') { merged.accountantName = name; merged.accountantApprovedAt = now; merged.accountantSignature = sig; merged.status = 'PENDING_DIRECTOR'; merged.rejectReason = ''; }
        else if (b.role === 'director') { merged.directorName = name; merged.directorApprovedAt = now; merged.directorSignature = sig; merged.status = 'PENDING_MINISTER'; merged.rejectReason = ''; }
        else if (b.role === 'minister') { merged.ministerName = name; merged.ministerApprovedAt = now; merged.ministerSignature = sig; merged.status = 'APPROVED'; merged.rejectReason = ''; }
        else return { error: json({ success: false, error: '유효하지 않은 결재 단계입니다.' }, 400) };
      } else {
        const suppliedPin = String(b.pin || '').trim();
        const rolePin = b.role === 'accountant' ? pins.accountantPin
          : b.role === 'director' ? pins.directorPin
          : b.role === 'minister' ? pins.ministerPin
          : '';
        if (rolePin) {
          if (!(await verifySecretD1(suppliedPin, rolePin))) return { error: json({ success: false, error: '결재자 PIN이 일치하지 않습니다.' }, 403) };
        } else if (pins.accountantPin || pins.directorPin || pins.ministerPin) {
          const validList = [pins.accountantPin, pins.directorPin, pins.ministerPin].filter(Boolean);
          let validAny = false;
          for (const st of validList) {
            if (await verifySecretD1(suppliedPin, st)) { validAny = true; break; }
          }
          if (!validAny) return { error: json({ success: false, error: '반려하려면 결재자 PIN을 입력해주세요.' }, 403) };
        }
        merged.status = 'REJECTED';
        merged.rejectReason = String(b.reason || '').trim() || '반려됨';
      }
      await env.DB.prepare(`
        UPDATE claims SET status=?, accountant_name=?, accountant_approved_at=?, accountant_signature=?, director_name=?, director_approved_at=?, director_signature=?, minister_name=?, minister_approved_at=?, minister_signature=?, reject_reason=?, updated_at=? WHERE id=?
      `).bind(
        merged.status, merged.accountantName, merged.accountantApprovedAt, merged.accountantSignature || '',
        merged.directorName, merged.directorApprovedAt, merged.directorSignature || '',
        merged.ministerName, merged.ministerApprovedAt, merged.ministerSignature || '',
        merged.rejectReason, now, id
      ).run();
      const updated = await env.DB.prepare(`SELECT * FROM claims WHERE id = ?`).bind(id).first();
      return { data: mapClaimD1(updated) };
    };

    const claimSignLinkMatch = path.match(/^\/claims\/([^/]+)\/sign-link$/);
    if (claimSignLinkMatch && method === 'POST') {
      await ensureClaimsTableD1();
      await ensureSignLinksTableD1();
      const id = decodeURIComponent(claimSignLinkMatch[1]);
      const existingRow = await env.DB.prepare(`SELECT * FROM claims WHERE id = ?`).bind(id).first();
      if (!existingRow) return json({ success: false, error: '청구서를 찾을 수 없습니다.' }, 404);
      const existing = mapClaimD1(existingRow);
      if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate)) return pastYearForbidden();
      const b = await request.json();
      const role = String(b?.role || '').trim();
      if (!['accountant', 'director', 'minister'].includes(role)) {
        return json({ success: false, error: '유효하지 않은 결재 단계입니다.' }, 400);
      }
      const token = Array.from(crypto.getRandomValues(new Uint8Array(16))).map(x => x.toString(16).padStart(2, '0')).join('');
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 72 * 3600 * 1000).toISOString();
      await env.DB.prepare(`
        INSERT INTO claim_sign_links (token, claim_id, role, expires_at, used_at, created_at)
        VALUES (?, ?, ?, ?, '', ?)
      `).bind(token, id, role, expiresAt, now.toISOString()).run();
      return json({ success: true, data: { token, role, expiresAt, path: `/sign.html?token=${token}` } });
    }

    const signRequestMatch = path.match(/^\/sign-request\/([^/]+)$/);
    if (signRequestMatch) {
      await ensureClaimsTableD1();
      await ensureSignLinksTableD1();
      const token = decodeURIComponent(signRequestMatch[1]).trim();
      const link = await env.DB.prepare(`SELECT * FROM claim_sign_links WHERE token = ?`).bind(token).first();
      if (!link) return json({ success: false, error: '유효하지 않은 서명 요청 링크입니다.' }, 404);
      if (new Date(link.expires_at).getTime() < Date.now()) {
        return json({ success: false, error: '만료된 서명 요청 링크입니다.' }, 410);
      }
      const existingRow = await env.DB.prepare(`SELECT * FROM claims WHERE id = ?`).bind(link.claim_id).first();
      if (!existingRow) return json({ success: false, error: '청구서를 찾을 수 없습니다.' }, 404);
      const existing = mapClaimD1(existingRow);

      if (method === 'GET') {
        const pins = await loadApprovalPinsD1();
        const rolePin = link.role === 'accountant' ? pins.accountantPin
          : link.role === 'director' ? pins.directorPin
          : link.role === 'minister' ? pins.ministerPin
          : '';
        return json({
          success: true,
          data: {
            token: link.token,
            role: link.role,
            usedAt: link.used_at || '',
            expiresAt: link.expires_at,
            pinRequired: Boolean(rolePin),
            claim: existing
          }
        });
      }
      if (method === 'POST') {
        if (link.used_at) return json({ success: false, error: '이미 처리된 서명 요청입니다.' }, 409);
        if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate)) return pastYearForbidden();
        const b = await request.json();
        const action = b?.action === 'reject' ? 'reject' : 'approve';
        const resObj = await applyClaimActionD1(link.claim_id, existing, action, { ...b, role: link.role });
        if (resObj.error) return resObj.error;
        await env.DB.prepare(`UPDATE claim_sign_links SET used_at = ? WHERE token = ?`).bind(new Date().toISOString(), token).run();
        return json({ success: true, data: resObj.data });
      }
    }

    const claimSyncMatch = path.match(/^\/claims\/([^/]+)\/sync-ledger$/);
    if (claimSyncMatch && method === 'POST') {
      await ensureClaimsTableD1();
      const id = decodeURIComponent(claimSyncMatch[1]);
      const existingRow = await env.DB.prepare(`SELECT * FROM claims WHERE id = ?`).bind(id).first();
      if (!existingRow) return json({ success: false, error: '청구서를 찾을 수 없습니다.' }, 404);
      const existing = mapClaimD1(existingRow);
      if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate)) return pastYearForbidden();
      if (existing.status !== 'APPROVED') return json({ success: false, error: '최종 승인(APPROVED)된 청구서만 장부에 반영할 수 있습니다.' }, 400);
      if (existing.ledgerSyncedAt) return json({ success: false, error: '이미 장부에 반영된 청구서입니다.' }, 400);

      const b = await request.json().catch(() => ({}));
      const mode = b.mode === 'both' ? 'both' : 'income';
      const now = new Date().toISOString();
      const targetDate = existing.receiptDate || existing.claimDate || now.split('T')[0];
      const items = Array.isArray(existing.items) ? existing.items : [];
      const firstDesc = items[0] ? `${items[0].codeLabel || ''}${items[0].detail ? ' - ' + items[0].detail : ''}` : '청구액';
      const summaryLabel = items.length > 1 ? `${firstDesc} 외 ${items.length - 1}건` : firstDesc;
      const incId = `inc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

      await env.DB.prepare(
        `INSERT INTO income_records (id, date, code, code_label, donator, item_name, quantity, amount, is_in_kind, memo, created_at)
         VALUES (?, ?, 'A01', '청구액(부서예산 청구)', ?, ?, 1, ?, 0, ?, ?)`
      ).bind(
        incId, targetDate,
        `${existing.departmentGroup || '교육'}사역원 ${existing.departmentName || '유년'}부`,
        `[청구서] ${summaryLabel}`,
        Number(existing.totalAmount) || 0,
        `청구서 연동 (${existing.id})`,
        now
      ).run();

      let createdExpenseCount = 0;
      if (mode === 'both') {
        const stmts = [];
        for (const it of items) {
          const amt = Number(it.amount) || 0;
          if (amt <= 0) continue;
          const sup = Math.round(amt / 1.1);
          const recId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          stmts.push(
            env.DB.prepare(
              `INSERT INTO receipts (id, date, merchant, items, quantity, amount, tax, supply_amount, payment_method, code, code_label, memo, file_path, file_name, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, '계좌이체', ?, ?, ?, '', '', ?)`
            ).bind(
              recId, targetDate, `${existing.departmentName || '유년'}부 청구정산`,
              it.detail || it.codeLabel || '청구 항목', Number(it.quantity) || 1,
              amt, amt - sup, sup, it.code || 'H04', it.codeLabel || '',
              `청구서 연동 (${existing.id})`, now
            )
          );
          createdExpenseCount++;
        }
        if (stmts.length > 0) await env.DB.batch(stmts);
      }

      await env.DB.prepare(`UPDATE claims SET ledger_synced_at=?, synced_income_id=?, updated_at=? WHERE id=?`).bind(now, incId, now, id).run();
      const updated = await env.DB.prepare(`SELECT * FROM claims WHERE id = ?`).bind(id).first();
      return json({ success: true, data: mapClaimD1(updated), createdIncomeId: incId, createdExpenseCount });
    }

    const claimActionMatch = path.match(/^\/claims\/([^/]+)\/(approve|reject)$/);
    if (claimActionMatch && method === 'POST') {
      await ensureClaimsTableD1();
      const id = decodeURIComponent(claimActionMatch[1]);
      const action = claimActionMatch[2];
      const existingRow = await env.DB.prepare(`SELECT * FROM claims WHERE id = ?`).bind(id).first();
      if (!existingRow) return json({ success: false, error: '청구서를 찾을 수 없습니다.' }, 404);
      const existing = mapClaimD1(existingRow);
      if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate)) return pastYearForbidden();

      const b = await request.json();
      const resObj = await applyClaimActionD1(id, existing, action, b);
      if (resObj.error) return resObj.error;
      return json({ success: true, data: resObj.data });
    }

    const claimIdMatch = path.match(/^\/claims\/([^/]+)$/);
    if (claimIdMatch) {
      await ensureClaimsTableD1();
      const id = decodeURIComponent(claimIdMatch[1]);
      const existingRow = await env.DB.prepare(`SELECT * FROM claims WHERE id = ?`).bind(id).first();
      if (!existingRow) return json({ success: false, error: '청구서를 찾을 수 없습니다.' }, 404);
      const existing = mapClaimD1(existingRow);
      if (method === 'PUT') {
        const b = await request.json();
        if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate) || isPastYear(b.fiscalYear) || isPastYear(b.claimDate)) return pastYearForbidden();
        const merged = { ...existing, ...b };
        const items = Array.isArray(merged.items) ? merged.items : [];
        const totalAmount = items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
        const now = new Date().toISOString();
        await env.DB.prepare(`
          UPDATE claims SET
            fiscal_year=?, claim_date=?, receipt_date=?, department_group=?, department_name=?, department_type=?,
            disbursement_officer=?, bank_name=?, bank_account=?, total_amount=?, items_json=?, status=?,
            accountant_name=?, accountant_approved_at=?, director_name=?, director_approved_at=?,
            minister_name=?, minister_approved_at=?, reject_reason=?, memo=?, updated_at=?
          WHERE id=?
        `).bind(
          Number(merged.fiscalYear) || existing.fiscalYear, merged.claimDate || existing.claimDate, merged.receiptDate || '',
          merged.departmentGroup || '교육', merged.departmentName || '유년', merged.departmentType || '부',
          merged.disbursementOfficer || '', merged.bankName || '', merged.bankAccount || '',
          totalAmount, JSON.stringify(items), merged.status || 'DRAFT',
          merged.accountantName || '', merged.accountantApprovedAt || '',
          merged.directorName || '', merged.directorApprovedAt || '',
          merged.ministerName || '', merged.ministerApprovedAt || '',
          merged.rejectReason || '', merged.memo || '', now, id
        ).run();
        const updated = await env.DB.prepare(`SELECT * FROM claims WHERE id = ?`).bind(id).first();
        return json({ success: true, data: mapClaimD1(updated) });
      }
      if (method === 'DELETE') {
        if (isPastYear(existing.fiscalYear) || isPastYear(existing.claimDate)) return pastYearForbidden();
        await env.DB.prepare(`DELETE FROM claims WHERE id = ?`).bind(id).run();
        return json({ success: true });
      }
    }

    return json({ error: `Not Found: ${method} /api${path}` }, 404);
  } catch (err) {
    return json({ success: false, error: String(err && err.message ? err.message : err) }, 500);
  }
}
