-- Remove the invoice check-number column and its trigger.
-- Does not rewrite other invoice fields. Does not read or write any organization.

SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS service_invoices_require_check_number ON public.service_invoices;
DROP FUNCTION IF EXISTS public.service_invoices_require_check_number();

ALTER TABLE public.service_invoices
  DROP CONSTRAINT IF EXISTS service_invoices_check_number_len;

ALTER TABLE public.service_invoices
  DROP COLUMN IF EXISTS check_number;

NOTIFY pgrst, 'reload schema';
