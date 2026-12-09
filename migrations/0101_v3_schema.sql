-- Mimeon v3 schema: experiments described as data, participants, enrollments, an event log, surveys, support.

CREATE TABLE IF NOT EXISTS experiments (
  code TEXT PRIMARY KEY,               -- '_base' holds shared texts and settings
  config TEXT NOT NULL,                -- JSON, see experiments/*.json
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS updates (
  update_id INTEGER PRIMARY KEY,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS participants (
  tg_id INTEGER PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  lang TEXT,
  enrollment_id INTEGER,               -- the current enrollment
  dialog_kind TEXT,                    -- 'support' | 'critical' while a ticket is being written
  dialog_ticket_id INTEGER,
  dialog_at TEXT,
  blocked_at TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS enrollments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL,
  experiment TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'tg',
  status TEXT NOT NULL DEFAULT 'onboarding',   -- onboarding | active | withdrawn
  step INTEGER NOT NULL DEFAULT 0,
  attrs TEXT NOT NULL DEFAULT '{}',
  flags TEXT NOT NULL DEFAULT '{}',
  reminders INTEGER NOT NULL DEFAULT 1,
  started_at TEXT NOT NULL,
  activated_at TEXT,
  ended_at TEXT,
  last_activity_at TEXT,
  UNIQUE (tg_id, experiment)
);
CREATE INDEX IF NOT EXISTS idx_enrollments_exp ON enrollments (experiment, status);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enrollment_id INTEGER,
  tg_id INTEGER,
  experiment TEXT,
  type TEXT NOT NULL,
  data TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_enrollment ON events (enrollment_id, type);
CREATE INDEX IF NOT EXISTS idx_events_exp ON events (experiment, type);

CREATE TABLE IF NOT EXISTS rule_sends (
  enrollment_id INTEGER NOT NULL,
  rule_id TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  last_at TEXT,
  PRIMARY KEY (enrollment_id, rule_id)
);

CREATE TABLE IF NOT EXISTS surveys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enrollment_id INTEGER NOT NULL,
  tg_id INTEGER NOT NULL,
  experiment TEXT NOT NULL,
  survey_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'in_progress',
  current_q INTEGER NOT NULL DEFAULT 1,
  total_q INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  last_answer_at TEXT,
  completed_at TEXT,
  UNIQUE (enrollment_id, survey_key)
);

CREATE TABLE IF NOT EXISTS answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  survey_id INTEGER NOT NULL,
  tg_id INTEGER NOT NULL,
  q_no INTEGER NOT NULL,
  question TEXT,
  status TEXT NOT NULL,                -- answered | skipped
  text TEXT,
  telegram_message_id INTEGER,
  at TEXT NOT NULL,
  UNIQUE (survey_id, q_no)
);

CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL,
  enrollment_id INTEGER,
  experiment TEXT,
  critical INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',  -- draft | new | in_progress | closed | cancelled
  preview TEXT,
  created_at TEXT NOT NULL,
  first_reply_at TEXT,
  last_activity_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets (status);
CREATE INDEX IF NOT EXISTS idx_tickets_user ON tickets (tg_id);

CREATE TABLE IF NOT EXISTS ticket_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  tg_id INTEGER NOT NULL,
  direction TEXT NOT NULL,             -- in | out
  body TEXT,
  telegram_message_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ticket_messages_ticket ON ticket_messages (ticket_id);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL,
  ticket_id INTEGER,
  message_id INTEGER,
  kind TEXT,
  mime TEXT,
  file_name TEXT,
  size INTEGER,
  r2_key TEXT,
  status TEXT NOT NULL,                -- stored | too_large | failed
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_ticket ON files (ticket_id);

CREATE TABLE IF NOT EXISTS owner_msgs (
  owner_msg_id INTEGER PRIMARY KEY,
  ticket_id INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL,
  ticket_id INTEGER,
  body TEXT NOT NULL,
  send_after TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', -- queued | sending | sent | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox (status, send_after);

CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  component TEXT NOT NULL,
  code TEXT NOT NULL,
  message TEXT,
  count INTEGER NOT NULL DEFAULT 1,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  alerted_at TEXT,
  UNIQUE (component, code)
);
