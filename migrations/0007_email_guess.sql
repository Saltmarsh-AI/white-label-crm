-- 1 = the email is a best guess (pattern), not confirmed. A real reply from the address clears it.
ALTER TABLE contacts ADD COLUMN email_guess INTEGER NOT NULL DEFAULT 0;
