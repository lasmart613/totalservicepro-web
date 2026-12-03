-- Remove the payment-acknowledgement columns and trigger.
-- Does not rewrite other invoice fields. Does not read or write any organization.

SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS service_invoices_arm_payment_ack ON public.service_invoices;
DROP FUNCTION IF EXISTS public.service_invoices_arm_payment_ack();

ALTER TABLE public.service_invoices
  DROP COLUMN IF EXISTS payment_ack_claimed_at,
  DROP COLUMN IF EXISTS payment_ack_claim,
  DROP COLUMN IF EXISTS payment_ack_sent_at,
  DROP COLUMN IF EXISTS payment_ack_pending_at;

NOTIFY pgrst, 'reload schema';
