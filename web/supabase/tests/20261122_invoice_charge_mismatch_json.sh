#!/usr/bin/env bash
# Scratch proof for the final claim function in 001002. Local Postgres only.
# Never production. Org 2655 is a QA id. Exit 0 means every check passed.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
DB=${PAY_DB:-invoice_charge_mismatch_json}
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
  20261122_001002_invoice_charge_mismatch.sql
do
  $P -c "BEGIN" -f "$ROOT/migrations/$mig" -c "COMMIT" >/tmp/pay-json-mig.log 2>&1 || {
    echo "FAIL migration $mig"
    cat /tmp/pay-json-mig.log
    exit 1
  }
done

$P <<'SQL' >/dev/null
INSERT INTO public.service_invoices (id, organization_id, status, total, amount_paid, stripe_session_id, payment_method, invoice_data)
VALUES
  (265530, 2655, 'sent', 80, 0, NULL, NULL, to_jsonb('{"line_items":[{"description":"New"}],"payment_currency":"usd","payment_amount_minor":8000}'::text)),
  (265531, 2655, 'partially_paid', 200, 40, 'cs_test_json_replay', 'Stripe', to_jsonb('{"line_items":[{"description":"Replay"}],"deposit":40,"last_payment_method":"Stripe","stripe_credited_session_id":"cs_test_json_replay","stripe_checkout_session_ids":["cs_test_json_replay"]}'::text)),
  (265532, 2655, 'sent', 50, 0, NULL, NULL, to_jsonb('{"line_items":[{"description":"Over"}],"payment_currency":"usd","payment_amount_minor":9000}'::text)),
  (265533, 2655, 'sent', 50, 0, NULL, NULL, '["bad"]'::jsonb);
SQL

NEW=$($P -At -c "SELECT public.apply_service_invoice_stripe_payment(265530, 'cs_test_json_new', 80, 'usd', '{}'::jsonb)->>'claimed'")
NEWLINE=$($P -At -c "SELECT (invoice_data #>> '{}')::jsonb -> 'line_items' -> 0 ->> 'description' FROM public.service_invoices WHERE id = 265530")
REPLAY=$($P -At -c "SELECT public.apply_service_invoice_stripe_payment(265531, 'cs_test_json_replay', 40, 'usd', '{}'::jsonb)->>'reason'")
REPLAYAMT=$($P -At -c "SELECT amount_paid FROM public.service_invoices WHERE id = 265531")
REPLAYLINE=$($P -At -c "SELECT (invoice_data #>> '{}')::jsonb -> 'line_items' -> 0 ->> 'description' FROM public.service_invoices WHERE id = 265531")
OVER=$($P -At -c "SELECT public.apply_service_invoice_stripe_payment(265532, 'cs_test_json_over', 90, 'usd', '{}'::jsonb)->>'reason'")
OVERAMT=$($P -At -c "SELECT amount_paid FROM public.service_invoices WHERE id = 265532")
OVERLINE=$($P -At -c "SELECT (invoice_data #>> '{}')::jsonb -> 'line_items' -> 0 ->> 'description' FROM public.service_invoices WHERE id = 265532")
BAD=$($P -At -c "SELECT public.apply_service_invoice_stripe_payment(265533, 'cs_test_json_bad', 10, 'usd', '{}'::jsonb)->>'reason'")
BADSTATE=$($P -At -c "SELECT amount_paid::text || ':' || invoice_data::text FROM public.service_invoices WHERE id = 265533")
BADLEDGER=$($P -At -c "SELECT outcome FROM public.service_invoice_stripe_payments WHERE session_id = 'cs_test_json_bad'")
BADREPLAY=$($P -At -c "SELECT (public.apply_service_invoice_stripe_payment(265533, 'cs_test_json_bad', 10, 'usd', '{}'::jsonb)->>'notify') || ':' || (SELECT count(*) FROM public.service_invoice_stripe_payments WHERE session_id = 'cs_test_json_bad')")
$P -c "INSERT INTO public.service_invoices (id, organization_id, status, total, amount_paid, invoice_data) VALUES (265535, 2655, 'sent', 15, 0, 'null'::jsonb)" >/dev/null
NULLPAY=$($P -At -c "SELECT public.apply_service_invoice_stripe_payment(265535, 'cs_test_json_null', 15, 'usd', '{}'::jsonb)->>'claimed'")
NULLAMT=$($P -At -c "SELECT amount_paid FROM public.service_invoices WHERE id = 265535")

check "json-string new payment credits" "$NEW $NEWLINE" "true New"
check "json-string replay keeps amount and line items" "$REPLAY $REPLAYAMT $REPLAYLINE" "possibly_already_credited 40.00 Replay"
check "json-string overpayment keeps amount and line items" "$OVER $OVERAMT $OVERLINE" "overpaid_not_credited 0.00 Over"
check "invalid invoice_data is refused unchanged" "$BAD $BADSTATE" 'invoice_data_invalid 0.00:["bad"]'
check "invalid invoice_data is recorded for review" "$BADLEDGER" "invoice_data_invalid"
check "invalid invoice_data replay stays one review row" "$BADREPLAY" "false:1"
check "json null invoice_data credits as empty data" "$NULLPAY $NULLAMT" "true 15.00"

for rb in \
  20261122_001002_invoice_charge_mismatch_rollback.sql \
  20261122_001001_invoice_claim_currency_rollback.sql \
  20261118_001000_service_invoice_stripe_payments_rollback.sql
do
  $P -c "BEGIN" -f "$ROOT/migrations/$rb" -c "COMMIT" >/tmp/pay-json-rb.log 2>&1 || {
    echo "FAIL rollback $rb"
    cat /tmp/pay-json-rb.log
    exit 1
  }
done
check "rollback drops the claim function" "$($P -At -c "SELECT to_regprocedure('public.apply_service_invoice_stripe_payment(bigint, text, numeric, text, jsonb)') IS NULL")" "t"
check "rollback keeps the json-string amount" "$($P -At -c "SELECT amount_paid FROM public.service_invoices WHERE id = 265530")" "80.00"

dropdb --if-exists "$DB" >/dev/null 2>&1 || true
if [ "$fail" = 0 ]; then echo "ALL PASS"; else echo "FAILED"; exit 1; fi
