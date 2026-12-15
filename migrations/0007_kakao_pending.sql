-- KakaoTalk receipt staging queue awaiting accountant OK before ledger insertion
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

CREATE INDEX IF NOT EXISTS idx_kakao_pending_status ON kakao_pending_receipts(status, created_at);
