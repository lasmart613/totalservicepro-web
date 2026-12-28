#!/usr/bin/env bash
# Scratch proof for 001003. Local Postgres only. Never production.
# Org 2655 is a QA id. Exit 0 means every check passed.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
DB=${PAY_DB:-invoice_data_invalid_resolution}
export PGHOST=${PGHOST:-/var/run/postgresql} PGPORT=${PGPORT:-5432} PGUSER=${PGUSER:-postgres}
P="psql -X -q -v ON_ERROR_STOP=1 -d $DB"
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2] want [$3]"; fail=1; fi; }

dropdb --if-exists "$DB" >/dev/null 2>&1 || true
createdb "$DB"

$P <<'SQL' >/dev/null
CREATE TABLE public.organizations (
  id bigint PRIMARY KEY,
  currency_code text
);
INSERT INTO public.organizations (id, currency_code) VALUES (2655, 'usd');
CREATE TABLE public.service_invoices (
  id bigint PRIMARY KEY,
  organization_id bigint,
  status text,
  total numeric(12,2),
  amount_paid numeric(12,2) DEFAULT 0,
  paid_at timestamptz,
  payment_method text,
  stripe_session_id text,
  invoice_data jsonb,
  updated_at timestamptz
);
SQL

for mig in \
  20261118_001000_service_invoice_stripe_payments.sql \
  20261122_001001_invoice_claim_currency.sql \
  20261122_001002_invoice_charge_mismatch.sql \
  20261122_001003_invoice_data_invalid_resolution.sql \
  20261122_001004_invoice_checkout_cleanup.sql \
  20261122_001005_invoice_checkout_cleanup_scan.sql \
  20261122_001006_invoice_checkout_cleanup_claim.sql
do
  $P -c "BEGIN" -f "$ROOT/migrations/$mig" -c "COMMIT" >/tmp/pay-resolve-mig.log 2>&1 || {
    echo "FAIL migration $mig"
    cat /tmp/pay-resolve-mig.log
    exit 1
  }
done

$P <<'SQL' >/dev/null
INSERT INTO public.service_invoices (id, organization_id, status, total, amount_paid, invoice_data)
VALUES
  (265540, 2655, 'sent', 40, 0, '["bad"]'::jsonb),
  (265541, 2655, 'sent', 80, 0, '["bad"]'::jsonb),
  (265542, 2655, 'void', 40, 0, '["bad"]'::jsonb),
  (265543, 2655, 'paid', 40, 40, '["bad"]'::jsonb),
  (265544, 2655, 'sent', 40, 0, '["bad"]'::jsonb);
SQL

$P -At -c "SELECT public.apply_service_invoice_stripe_payment(265540, 'cs_test_resolve', 40, 'usd', '{}'::jsonb)" >/dev/null
$P -At -c "SELECT public.apply_service_invoice_stripe_payment(265541, 'cs_test_keep_a', 30, 'usd', '{}'::jsonb)" >/dev/null
$P -At -c "SELECT public.apply_service_invoice_stripe_payment(265541, 'cs_test_keep_b', 20, 'usd', '{}'::jsonb)" >/dev/null
$P -At -c "SELECT public.apply_service_invoice_stripe_payment(265542, 'cs_test_void', 40, 'usd', '{}'::jsonb)" >/dev/null
$P -At -c "SELECT public.apply_service_invoice_stripe_payment(265543, 'cs_test_paid', 40, 'usd', '{}'::jsonb)" >/dev/null
$P -At -c "SELECT public.apply_service_invoice_stripe_payment(265544, 'cs_test_over', 55, 'usd', '{}'::jsonb)" >/dev/null
$P -c "UPDATE public.service_invoices SET invoice_data = '{\"line_items\":[{\"description\":\"Repaired\"}]}'::jsonb WHERE id IN (265540, 265541, 265542, 265543, 265544)" >/dev/null

OPEN=$($P -At -c "SELECT count(*) FROM public.service_invoice_stripe_payments WHERE invoice_id = 265540 AND outcome = 'invoice_data_invalid'")
CREDIT=$($P -At -c "SELECT public.resolve_service_invoice_invalid_payment(265540, 'cs_test_resolve', 'credit')->>'amount_paid'")
CREDITAGAIN=$($P -At -c "SELECT public.resolve_service_invoice_invalid_payment(265540, 'cs_test_resolve', 'credit')->>'already_resolved'")
CREDITAMT=$($P -At -c "SELECT amount_paid FROM public.service_invoices WHERE id = 265540")
REPLAY=$($P -At -c "SELECT public.apply_service_invoice_stripe_payment(265540, 'cs_test_resolve', 40, 'usd', '{}'::jsonb)->>'already_applied'")
REPLAYAMT=$($P -At -c "SELECT amount_paid FROM public.service_invoices WHERE id = 265540")
LINE=$($P -At -c "SELECT invoice_data -> 'line_items' -> 0 ->> 'description' FROM public.service_invoices WHERE id = 265540")

RELEASE=$($P -At -c "SELECT public.resolve_service_invoice_invalid_payment(265541, 'cs_test_keep_a', 'release')->>'unresolved'")
STILL=$($P -At -c "SELECT outcome FROM public.service_invoice_stripe_payments WHERE session_id = 'cs_test_keep_b'")
RELAMT=$($P -At -c "SELECT amount_paid FROM public.service_invoices WHERE id = 265541")
RELREPLAY=$($P -At -c "SELECT public.apply_service_invoice_stripe_payment(265541, 'cs_test_keep_a', 30, 'usd', '{}'::jsonb)->>'reason'")
RELREPLAYAMT=$($P -At -c "SELECT amount_paid FROM public.service_invoices WHERE id = 265541")

check "repairing invoice data leaves the review row" "$OPEN" "1"
check "credit resolution applies the payment once" "$CREDIT $CREDITAMT" "40.00 40.00"
check "credit replay does not add the amount again" "$CREDITAGAIN $REPLAY $REPLAYAMT" "true true 40.00"
check "credit keeps the repaired line item" "$LINE" "Repaired"
check "releasing one payment leaves the other unresolved" "$RELEASE $STILL $RELAMT" "1 invoice_data_invalid 0.00"
check "a released payment is not credited on replay" "$RELREPLAY $RELREPLAYAMT" "invoice_data_invalid_released 0.00"

VOID=$($P -At -c "SELECT public.resolve_service_invoice_invalid_payment(265542, 'cs_test_void', 'credit')->>'reason'")
VOIDSTATE=$($P -At -c "SELECT status || ':' || amount_paid::text || ':' || (SELECT outcome FROM public.service_invoice_stripe_payments WHERE session_id = 'cs_test_void') FROM public.service_invoices WHERE id = 265542")
PAID=$($P -At -c "SELECT public.resolve_service_invoice_invalid_payment(265543, 'cs_test_paid', 'credit')->>'reason'")
PAIDSTATE=$($P -At -c "SELECT amount_paid::text || ':' || (SELECT outcome FROM public.service_invoice_stripe_payments WHERE session_id = 'cs_test_paid') FROM public.service_invoices WHERE id = 265543")
OVER=$($P -At -c "SELECT public.resolve_service_invoice_invalid_payment(265544, 'cs_test_over', 'credit')->>'reason'")
OVERSTATE=$($P -At -c "SELECT amount_paid::text || ':' || (SELECT outcome FROM public.service_invoice_stripe_payments WHERE session_id = 'cs_test_over') FROM public.service_invoices WHERE id = 265544")
LATER=$($P -At -c "SELECT public.apply_service_invoice_stripe_payment(265541, 'cs_test_later', 10, 'usd', '{}'::jsonb)->>'reason'")
LATERAMT=$($P -At -c "SELECT amount_paid FROM public.service_invoices WHERE id = 265541")
check "credit refuses a void invoice and leaves the payment unresolved" "$VOID $VOIDSTATE" "invoice_void void:0.00:invoice_data_invalid"
check "credit refuses an already paid invoice and keeps the review block" "$PAID $PAIDSTATE" "invoice_already_paid 40.00:invoice_data_invalid"
check "credit refuses an amount over the balance and keeps the review block" "$OVER $OVERSTATE" "amount_exceeds_balance 0.00:invoice_data_invalid"
check "a later session is held for review while another payment is unresolved" "$LATER $LATERAMT" "invoice_data_invalid 0.00"

$P -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'invoice_client') THEN CREATE ROLE invoice_client NOINHERIT; END IF; END \$\$;" >/dev/null
DENIED=$($P -At -c "SET ROLE invoice_client; SELECT public.resolve_service_invoice_invalid_payment(265541, 'cs_test_keep_b', 'release');" 2>&1 || true)
$P -c "RESET ROLE" >/dev/null
check "client cannot resolve a review payment" "$(printf '%s' "$DENIED" | grep -c 'permission denied')" "1"

$P -c "BEGIN" -f "$ROOT/migrations/20261122_001006_invoice_checkout_cleanup_claim_rollback.sql" -c "COMMIT" >/tmp/pay-cleanup-claim-rb.log 2>&1 || {
  echo "FAIL rollback 001006"
  cat /tmp/pay-cleanup-claim-rb.log
  exit 1
}
check "claim rollback drops the cleanup lease" "$($P -At -c "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'service_invoice_checkout_cleanup' AND column_name = 'claimed_until'")" "0"

$P -c "BEGIN" -f "$ROOT/migrations/20261122_001005_invoice_checkout_cleanup_scan_rollback.sql" -c "COMMIT" >/tmp/pay-cleanup-scan-rb.log 2>&1 || {
  echo "FAIL rollback 001005"
  cat /tmp/pay-cleanup-scan-rb.log
  exit 1
}
check "scan rollback drops the scan cursor" "$($P -At -c "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'service_invoice_checkout_cleanup' AND column_name = 'scan_after'")" "0"

$P -c "BEGIN" -f "$ROOT/migrations/20261122_001004_invoice_checkout_cleanup_rollback.sql" -c "COMMIT" >/tmp/pay-cleanup-rb.log 2>&1 || {
  echo "FAIL rollback 001004"
  cat /tmp/pay-cleanup-rb.log
  exit 1
}
check "cleanup rollback drops the cleanup table" "$($P -At -c "SELECT to_regclass('public.service_invoice_checkout_cleanup') IS NULL")" "t"

$P -c "BEGIN" -f "$ROOT/migrations/20261122_001003_invoice_data_invalid_resolution_rollback.sql" -c "COMMIT" >/tmp/pay-resolve-rb-blocked.log 2>&1 || true
check "rollback stops while a released review row remains" "$(grep -c '001003 rollback aborted' /tmp/pay-resolve-rb-blocked.log)" "1"
$P -c "DELETE FROM public.service_invoice_stripe_payments WHERE outcome = 'invoice_data_invalid_released'" >/dev/null
$P -c "BEGIN" -f "$ROOT/migrations/20261122_001003_invoice_data_invalid_resolution_rollback.sql" -c "COMMIT" >/tmp/pay-resolve-rb.log 2>&1 || {
  echo "FAIL rollback 001003"
  cat /tmp/pay-resolve-rb.log
  exit 1
}
check "rollback drops the resolve function" "$($P -At -c "SELECT to_regprocedure('public.resolve_service_invoice_invalid_payment(bigint, text, text)') IS NULL")" "t"
check "rollback keeps the credited amount" "$($P -At -c "SELECT amount_paid FROM public.service_invoices WHERE id = 265540")" "40.00"

dropdb --if-exists "$DB" >/dev/null 2>&1 || true
if [ "$fail" = 0 ]; then echo "ALL PASS"; else echo "FAILED"; exit 1; fi
