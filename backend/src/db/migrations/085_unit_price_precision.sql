-- Unit prices (NAVs, share prices, average cost) need 4 decimals: a fund NAV of
-- 12.3456 was being stored as 12.35. Money amounts stay at 2 decimals.
-- Widening the scale only adds digits, so existing values are kept exactly, and
-- running this twice changes nothing.
ALTER TABLE investments ALTER COLUMN purchase_price_per_unit TYPE NUMERIC(15,4);
ALTER TABLE investments ALTER COLUMN current_nav_or_price TYPE NUMERIC(15,4);
ALTER TABLE investment_transactions ALTER COLUMN price_per_unit TYPE NUMERIC(15,4);
ALTER TABLE investment_transactions ALTER COLUMN avg_price_before TYPE NUMERIC(15,4);
