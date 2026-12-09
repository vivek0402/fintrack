-- Links a bank transaction to the buy/sell ledger row it paid for or came from,
-- so editing or deleting the transaction keeps the holding right. Only rows
-- created from now on are linked: existing holdings count as already owned, so
-- there is deliberately no backfill.

-- seq: the order entries were applied to a holding (created_at is the start of
-- the DB transaction, which can differ). avg_price_before: the holding's average
-- buy price just before the entry, so it can be taken out again exactly.
ALTER TABLE investment_transactions ADD COLUMN IF NOT EXISTS seq BIGSERIAL;
ALTER TABLE investment_transactions ADD COLUMN IF NOT EXISTS avg_price_before NUMERIC(15,2);

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS investment_transaction_id UUID
    REFERENCES investment_transactions(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_investment_txn
  ON transactions(investment_transaction_id) WHERE investment_transaction_id IS NOT NULL;

-- A fully sold holding stays, with its history, at 0 units. Drop the old
-- "units > 0" check whatever it is called: left behind, every full sale fails.
DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'investments'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%units > %'
  LOOP
    EXECUTE format('ALTER TABLE investments DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE investments DROP CONSTRAINT IF EXISTS investments_units_check;
ALTER TABLE investments ADD CONSTRAINT investments_units_check CHECK (units >= 0);
