-- Weekly Church Bulletin Archive & Recap Table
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

CREATE INDEX IF NOT EXISTS idx_bulletins_date ON bulletins(bulletin_date);
