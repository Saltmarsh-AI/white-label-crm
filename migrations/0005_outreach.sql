-- Do-not-contact flag on people, and one row per intro email sequence (intro plus up to two follow-ups)
-- so replies can be matched back to the lead and follow-ups stop when someone answers.

ALTER TABLE contacts ADD COLUMN do_not_contact INTEGER NOT NULL DEFAULT 0;
ALTER TABLE contacts ADD COLUMN dnc_at TEXT;
ALTER TABLE contacts ADD COLUMN dnc_reason TEXT;

CREATE TABLE IF NOT EXISTS outreach (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  to_email TEXT NOT NULL COLLATE NOCASE,
  subject TEXT NOT NULL,
  step INTEGER NOT NULL DEFAULT 1,          -- emails sent so far: 1 intro, 2 and 3 follow-ups
  followups INTEGER NOT NULL DEFAULT 1,     -- 1 = send follow-ups automatically if there's no reply
  next_date TEXT,                           -- when the next follow-up goes out (NULL = none)
  message_id TEXT,                          -- Outlook id of the intro in Sent Items (immutable id)
  conversation_id TEXT,
  last_error TEXT,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  replied_at TEXT,
  stopped_at TEXT,
  stop_reason TEXT
);
CREATE INDEX IF NOT EXISTS outreach_open ON outreach (user_id, replied_at, stopped_at);
CREATE INDEX IF NOT EXISTS outreach_conv ON outreach (conversation_id);
CREATE INDEX IF NOT EXISTS outreach_email ON outreach (to_email);
