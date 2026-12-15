-- Track whether an approved claim has been synced into income/receipts ledger
ALTER TABLE claims ADD COLUMN ledger_synced_at TEXT DEFAULT '';
ALTER TABLE claims ADD COLUMN synced_income_id TEXT DEFAULT '';
