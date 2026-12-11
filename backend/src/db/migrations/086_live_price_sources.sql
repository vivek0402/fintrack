-- Stocks (yahoo) and crypto (coingecko) join mutual funds as live-priced holdings.
ALTER TABLE investments DROP CONSTRAINT IF EXISTS investments_price_source_check;
ALTER TABLE investments ADD CONSTRAINT investments_price_source_check
  CHECK (price_source IN ('manual', 'mfapi', 'yahoo', 'coingecko'));
