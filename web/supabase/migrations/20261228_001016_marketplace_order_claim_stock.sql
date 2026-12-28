SET LOCAL lock_timeout = '5s';

-- 001016: claim marketplace stock for one order. NOT APPLIED by the PR that
-- adds this file. Do not run it against production from that change.
-- This file does not backfill existing listings.
--
-- Stock uses the same sources and precedence as checkout listingQuantity:
-- quantity, then qty, then details.quantity_available, details.quantity,
-- details.qty. A null count is untracked stock. Checkout still sells that
-- listing, and the previous fulfillment left it unchanged. The claim does
-- the same and returns claimed.
--
-- A tracked count is locked on the listing row, then decremented only when
-- it covers the order. The remaining count is written to quantity, matching
-- the previous sale write. A short listing marks the order refund_review
-- and leaves stock unchanged.
--
-- The call must match the stored order's listing_id and quantity. A mismatch
-- returns mismatch and changes neither stock nor the order.
--
-- One transaction flips marketplace_orders from stock_pending to paid only
-- after the stock decision. A second delivery of the same order sees paid
-- or refund_review and does not decrement again.
--
-- service_role only. search_path is empty so every name is schema-qualified.
-- Rollback: 20261228_001016_marketplace_order_claim_stock_rollback.sql

CREATE OR REPLACE FUNCTION public.marketplace_listing_stock_count(
  p_quantity integer,
  p_qty text,
  p_details jsonb
) RETURNS integer
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_raw text;
  v_num numeric;
BEGIN
  IF p_quantity IS NOT NULL THEN
    RETURN GREATEST(0, p_quantity);
  END IF;

  -- Same ?? rule as listingQuantity: only a missing value falls through.
  -- A blank or non-numeric value is untracked, and a later field is not used.
  IF p_qty IS NOT NULL THEN
    v_raw := pg_catalog.btrim(p_qty);
  ELSIF p_details IS NOT NULL AND pg_catalog.jsonb_typeof(p_details) = 'object' THEN
    IF p_details ? 'quantity_available' AND pg_catalog.jsonb_typeof(p_details -> 'quantity_available') <> 'null' THEN
      v_raw := pg_catalog.btrim(p_details ->> 'quantity_available');
    ELSIF p_details ? 'quantity' AND pg_catalog.jsonb_typeof(p_details -> 'quantity') <> 'null' THEN
      v_raw := pg_catalog.btrim(p_details ->> 'quantity');
    ELSIF p_details ? 'qty' AND pg_catalog.jsonb_typeof(p_details -> 'qty') <> 'null' THEN
      v_raw := pg_catalog.btrim(p_details ->> 'qty');
    END IF;
  END IF;

  IF v_raw IS NULL OR v_raw = '' THEN
    RETURN NULL;
  END IF;

  BEGIN
    v_num := v_raw::numeric;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN NULL;
  END;
  IF v_num IS NULL OR v_num <> v_num THEN
    RETURN NULL;
  END IF;
  RETURN GREATEST(0, pg_catalog.floor(v_num)::integer);
END;
$$;

CREATE OR REPLACE FUNCTION public.marketplace_order_claim_stock(
  p_order_id uuid,
  p_listing_id uuid,
  p_quantity integer
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order_listing uuid;
  v_order_quantity integer;
  v_status text;
  v_listing_quantity integer;
  v_listing_qty text;
  v_details jsonb;
  v_stock integer;
  v_next integer;
BEGIN
  IF p_order_id IS NULL OR p_listing_id IS NULL OR p_quantity IS NULL OR p_quantity < 1 THEN
    RAISE EXCEPTION 'marketplace_order_claim_stock: order, listing, and a positive quantity are required'
      USING ERRCODE = '22023';
  END IF;

  SELECT o.listing_id, o.quantity, o.status
    INTO v_order_listing, v_order_quantity, v_status
  FROM public.marketplace_orders o
  WHERE o.id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'marketplace_order_claim_stock: order % is not claimable', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_order_listing IS DISTINCT FROM p_listing_id
     OR v_order_quantity IS DISTINCT FROM p_quantity THEN
    RETURN 'mismatch';
  END IF;

  IF v_status = 'paid' THEN
    RETURN 'already_settled';
  END IF;
  IF v_status = 'refund_review' THEN
    RETURN 'refund_review';
  END IF;
  IF v_status IS DISTINCT FROM 'stock_pending' THEN
    RAISE EXCEPTION 'marketplace_order_claim_stock: order % is not claimable', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT l.quantity, pg_catalog.to_jsonb(l) ->> 'qty', l.details
    INTO v_listing_quantity, v_listing_qty, v_details
  FROM public.marketplace_listings l
  WHERE l.id = p_listing_id
  FOR UPDATE;

  IF NOT FOUND THEN
    UPDATE public.marketplace_orders
    SET status = 'refund_review',
        updated_at = pg_catalog.now()
    WHERE id = p_order_id;
    RETURN 'refund_review';
  END IF;

  v_stock := public.marketplace_listing_stock_count(v_listing_quantity, v_listing_qty, v_details);

  IF v_stock IS NULL THEN
    UPDATE public.marketplace_orders
    SET status = 'paid',
        updated_at = pg_catalog.now()
    WHERE id = p_order_id;
    RETURN 'claimed';
  END IF;

  IF v_stock < p_quantity THEN
    UPDATE public.marketplace_orders
    SET status = 'refund_review',
        updated_at = pg_catalog.now()
    WHERE id = p_order_id;
    RETURN 'refund_review';
  END IF;

  v_next := v_stock - p_quantity;
  UPDATE public.marketplace_listings
  SET quantity = v_next,
      status = CASE WHEN v_next = 0 THEN 'sold' ELSE status END,
      updated_at = pg_catalog.now()
  WHERE id = p_listing_id;

  UPDATE public.marketplace_orders
  SET status = 'paid',
      updated_at = pg_catalog.now()
  WHERE id = p_order_id;

  RETURN 'claimed';
END;
$$;

COMMENT ON FUNCTION public.marketplace_listing_stock_count(integer, text, jsonb) IS
  '001016: checkout stock precedence. quantity, then qty, then details.quantity_available, details.quantity, details.qty. Null means untracked.';

COMMENT ON FUNCTION public.marketplace_order_claim_stock(uuid, uuid, integer) IS
  '001016: lock the order and listing. Reject a listing or quantity that does not match the stored order. Untracked stock is claimed without a stock write. Tracked stock decrements once. A short listing becomes refund_review. A repeat does not decrement.';

REVOKE ALL ON FUNCTION public.marketplace_listing_stock_count(integer, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.marketplace_listing_stock_count(integer, text, jsonb) FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.marketplace_order_claim_stock(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.marketplace_order_claim_stock(uuid, uuid, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketplace_order_claim_stock(uuid, uuid, integer) TO service_role;

SELECT '001016 ok' AS status;
