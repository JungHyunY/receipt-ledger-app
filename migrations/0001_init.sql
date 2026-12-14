-- Cloudflare D1 Schema for Yoonikon Receipt Ledger (Church Accounting)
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

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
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

CREATE INDEX IF NOT EXISTS idx_receipts_date ON receipts(date);
CREATE INDEX IF NOT EXISTS idx_receipts_code ON receipts(code);
CREATE INDEX IF NOT EXISTS idx_income_date ON income_records(date);
CREATE INDEX IF NOT EXISTS idx_bulletins_date ON bulletins(bulletin_date);
