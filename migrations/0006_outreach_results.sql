-- How an intro sequence turned out: the reply's tone and whether a call got booked.
ALTER TABLE outreach ADD COLUMN outcome TEXT;      -- 'Positive', 'Not now', 'Not interested' (set by hand)
ALTER TABLE outreach ADD COLUMN booked_at TEXT;    -- set by hand, or when the lead moves to "Meeting set"
