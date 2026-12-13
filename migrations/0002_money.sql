-- Money: signed contracts, invoices, payments received, and sales commissions.
-- Commissions are created automatically when a payment is logged, from the contract's sales credits.

CREATE TABLE IF NOT EXISTS contracts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'Project',        -- Assessment, Project, Fractional, Other
  status TEXT NOT NULL DEFAULT 'Signed',       -- Draft, Signed, Active, Complete, Cancelled
  amount INTEGER,                              -- total fixed fee (projects, assessments)
  monthly INTEGER,                             -- monthly fee (Fractional)
  signed_date TEXT,
  start_date TEXT,
  end_date TEXT,
  file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Who earns commission on a contract, at what rate, and for how long.
CREATE TABLE IF NOT EXISTS contract_credits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  role TEXT NOT NULL DEFAULT 'Full cycle',     -- Full cycle, Intro, Referral
  rate REAL NOT NULL,                          -- percent, e.g. 15
  months INTEGER,                              -- only payments within this many months of the start count; NULL = no limit
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  number TEXT,
  issue_date TEXT NOT NULL,
  due_date TEXT,
  amount INTEGER NOT NULL,
  void INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  paid_date TEXT NOT NULL,
  amount INTEGER NOT NULL,
  method TEXT,
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Earned when a payment comes in (or added by hand as a bonus). paid_date is set when the company pays it out.
CREATE TABLE IF NOT EXISTS commissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  payment_id INTEGER REFERENCES payments(id) ON DELETE CASCADE,
  credit_id INTEGER REFERENCES contract_credits(id) ON DELETE SET NULL,
  contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'Commission',     -- Commission, Bonus, Adjustment
  earned_date TEXT NOT NULL,
  base INTEGER,                                -- the payment amount it was figured on
  rate REAL,
  amount INTEGER NOT NULL,
  paid_date TEXT,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS contracts_account ON contracts(account_id);
CREATE INDEX IF NOT EXISTS contracts_lead ON contracts(lead_id);
CREATE INDEX IF NOT EXISTS credits_contract ON contract_credits(contract_id);
CREATE INDEX IF NOT EXISTS invoices_contract ON invoices(contract_id);
CREATE INDEX IF NOT EXISTS payments_invoice ON payments(invoice_id);
CREATE INDEX IF NOT EXISTS commissions_user ON commissions(user_id);
CREATE INDEX IF NOT EXISTS commissions_payment ON commissions(payment_id);
