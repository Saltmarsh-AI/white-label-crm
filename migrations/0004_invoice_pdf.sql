-- Branded invoice PDFs: who to bill on each contract, the line shown on each invoice,
-- and business details printed on every invoice (address, payment instructions).
ALTER TABLE contracts ADD COLUMN bill_to TEXT;      -- attention line and mailing address, one per line
ALTER TABLE contracts ADD COLUMN bill_email TEXT;   -- where invoices go (accounts payable or the client contact)
ALTER TABLE invoices ADD COLUMN description TEXT;   -- the line item printed on the invoice
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
