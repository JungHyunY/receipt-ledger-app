-- Payment Claim & 3-Step Electronic Approval Table (수원 서부교회 일반회계 청구서)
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
  director_name TEXT DEFAULT '',
  director_approved_at TEXT DEFAULT '',
  minister_name TEXT DEFAULT '',
  minister_approved_at TEXT DEFAULT '',
  reject_reason TEXT DEFAULT '',
  memo TEXT DEFAULT '',
  created_at TEXT,
  updated_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_claims_year ON claims(fiscal_year, claim_date);
