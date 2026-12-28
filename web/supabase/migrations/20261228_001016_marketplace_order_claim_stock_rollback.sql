SET LOCAL lock_timeout = '5s';

-- Rollback for 20261228_001016_marketplace_order_claim_stock.sql.
-- Drops the claim function and the stock-count helper. Does not change
-- orders or listing quantities, and does not backfill listings.

DROP FUNCTION IF EXISTS public.marketplace_order_claim_stock(uuid, uuid, integer);
DROP FUNCTION IF EXISTS public.marketplace_listing_stock_count(integer, text, jsonb);

SELECT '001016 rollback ok' AS status;
