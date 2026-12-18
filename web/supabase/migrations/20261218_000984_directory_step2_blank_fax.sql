-- 000984: missing or blank fax on directory registration step 2.
--
-- 000976 added fax to directory_registration_step2. The v_clean arm was
--   CASE WHEN fax_phone_ok(nullif(left(clean(fax), 50), ''))
--        THEN left(clean(fax), 50) END
-- fax_phone_ok(NULL) is true, so a missing or blank fax (the public
-- directory form has no fax field) took the THEN branch and produced ''.
-- jsonb_strip_nulls keeps '', and
--   fax = coalesce(v_clean->>'fax', fax)
-- wrote '' into organizations.fax. That fails organizations_fax_phone_ok
-- (23514). An invalid fax already fell through to NULL and was not stored.
--
-- The fax arm now returns NULL for missing, blank, and invalid input
-- (jsonb_strip_nulls drops it) and the trimmed left-50 text for a valid
-- fax. The UPDATE ignores '' as well:
--   fax = coalesce(nullif(v_clean->>'fax', ''), fax)
-- so a blank never overwrites a stored fax.
--
-- No other field in this function has the same shape. contact_name, phone,
-- alt_phone, website, address, address_line2, city, description, and
-- services_offered already pass through nullif(..., ''). state, zip, and
-- the integer arms return NULL unless the value matches. brands, coverage,
-- and modalities return NULL when the cleaned list is empty.
--
-- Same signature, SECURITY DEFINER, and search_path ''. Same grants:
-- service_role only. anon and authenticated stay revoked.
--
-- Not applied by this pull request. Apply as one transaction:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
--     -f web/supabase/migrations/20261218_000984_directory_step2_blank_fax.sql
-- Rollback: 20261218_000984_directory_step2_blank_fax_rollback.sql
--
-- Safe to re-run. Does not UPDATE any organization row.

SET lock_timeout = '5s';

DO $$
BEGIN
  IF to_regprocedure('public.fax_phone_ok(text)') IS NULL THEN
    RAISE EXCEPTION '000984 drift: public.fax_phone_ok(text) is missing';
  END IF;
  IF to_regprocedure('public.directory_registration_step2(uuid, jsonb)') IS NULL THEN
    RAISE EXCEPTION '000984 drift: public.directory_registration_step2(uuid, jsonb) is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public'
      AND r.relname = 'organizations'
      AND c.conname = 'organizations_fax_phone_ok'
  ) THEN
    RAISE EXCEPTION '000984 drift: organizations_fax_phone_ok is missing';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.directory_registration_step2(
  p_registration_id uuid,
  p_fields jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  f jsonb := coalesce(p_fields, '{}'::jsonb);
  r public.directory_registrations%ROWTYPE;
  o public.organizations%ROWTYPE;
  v_org_id bigint;
  v_match bigint;
  v_brands text[];
  v_terr text[];
  v_spec text[];
  v_clean jsonb;
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);

  IF p_registration_id IS NULL OR pg_catalog.jsonb_typeof(f) <> 'object' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;

  SELECT x.organization_id INTO v_org_id FROM public.directory_registrations x WHERE x.id = p_registration_id;
  IF NOT FOUND THEN
    -- Only signed tokens reach here, so an unknown id is the honeypot decoy. First use gets the same
    -- answer as a real completion; a replay gets the same refusal a real replay gets (QA L-12).
    -- The decoy id is remembered in directory_form_tickets (random uuid, no collision with ticket nonces).
    INSERT INTO public.directory_form_tickets (nonce, used_at) VALUES (p_registration_id, pg_catalog.now())
    ON CONFLICT (nonce) DO NOTHING;
    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'expired');
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'status', 'received');
  END IF;

  -- Lock order: organization row, then registration row.
  IF v_org_id IS NOT NULL THEN
    SELECT * INTO o FROM public.organizations WHERE id = v_org_id FOR UPDATE;
  END IF;
  SELECT * INTO r FROM public.directory_registrations WHERE id = p_registration_id FOR UPDATE;

  SELECT coalesce(array_agg(DISTINCT pg_catalog.left(public.directory_clean_text(v), 80))
                  FILTER (WHERE public.directory_clean_text(v) <> ''), '{}')
    INTO v_brands
  FROM (SELECT v FROM pg_catalog.jsonb_array_elements_text(
          CASE WHEN pg_catalog.jsonb_typeof(f->'brands') = 'array' THEN f->'brands' ELSE '[]'::jsonb END) v
        LIMIT 40) s;
  SELECT coalesce(array_agg(DISTINCT pg_catalog.left(public.directory_clean_text(v), 80))
                  FILTER (WHERE public.directory_clean_text(v) <> ''), '{}')
    INTO v_terr
  FROM (SELECT v FROM pg_catalog.jsonb_array_elements_text(
          CASE WHEN pg_catalog.jsonb_typeof(f->'coverage') = 'array' THEN f->'coverage' ELSE '[]'::jsonb END) v
        LIMIT 60) s;
  SELECT coalesce(array_agg(DISTINCT pg_catalog.left(public.directory_clean_text(v), 80))
                  FILTER (WHERE public.directory_clean_text(v) <> ''), '{}')
    INTO v_spec
  FROM (SELECT v FROM pg_catalog.jsonb_array_elements_text(
          CASE WHEN pg_catalog.jsonb_typeof(f->'modalities') = 'array' THEN f->'modalities' ELSE '[]'::jsonb END) v
        LIMIT 40) s;

  -- Allow-listed, cleaned fields (used as-is for a match; mapped to columns for a real org).
  v_clean := pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
    'contact_name', nullif(pg_catalog.left(public.directory_clean_text(f->>'contact_name'), 120), ''),
    'phone', nullif(pg_catalog.left(public.directory_clean_text(f->>'phone'), 40), ''),
    'fax', CASE WHEN public.fax_phone_ok(nullif(pg_catalog.left(public.directory_clean_text(f->>'fax'), 50), '')) THEN nullif(pg_catalog.left(public.directory_clean_text(f->>'fax'), 50), '') END,
    'alt_phone', nullif(pg_catalog.left(public.directory_clean_text(f->>'alt_phone'), 40), ''),
    'website', nullif(pg_catalog.left(public.directory_clean_text(f->>'website'), 200), ''),
    'address', nullif(pg_catalog.left(public.directory_clean_text(f->>'address'), 200), ''),
    'address_line2', nullif(pg_catalog.left(public.directory_clean_text(f->>'address_line2'), 200), ''),
    'city', nullif(pg_catalog.left(public.directory_clean_text(f->>'city'), 80), ''),
    'state', CASE WHEN pg_catalog.upper(pg_catalog.btrim(coalesce(f->>'state', ''))) ~ '^[A-Z]{2}$'
                  THEN pg_catalog.upper(pg_catalog.btrim(f->>'state')) END,
    'zip', CASE WHEN pg_catalog.btrim(coalesce(f->>'zip', '')) ~ '^[0-9]{5}(-[0-9]{4})?$' THEN pg_catalog.btrim(f->>'zip') END,
    'description', nullif(pg_catalog.left(public.directory_clean_text(f->>'description'), 1000), ''),
    'services_offered', nullif(pg_catalog.left(public.directory_clean_text(f->>'services_offered'), 500), ''),
    'years_in_business', CASE WHEN (f->>'years_in_business') ~ '^[0-9]{1,3}$' THEN (f->>'years_in_business')::integer END,
    'num_techs', CASE WHEN (f->>'num_techs') ~ '^[0-9]{1,4}$' THEN (f->>'num_techs')::integer END,
    'num_locations', CASE WHEN (f->>'num_locations') ~ '^[0-9]{1,4}$' THEN (f->>'num_locations')::integer END,
    'brands', CASE WHEN cardinality(v_brands) > 0 THEN pg_catalog.to_jsonb(v_brands) END,
    'coverage', CASE WHEN cardinality(v_terr) > 0 THEN pg_catalog.to_jsonb(v_terr) END,
    'modalities', CASE WHEN cardinality(v_spec) > 0 THEN pg_catalog.to_jsonb(v_spec) END));

  IF r.step <> 1 OR r.created_at <= pg_catalog.clock_timestamp() - interval '2 hours' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'expired');
  END IF;

  IF r.organization_id IS NULL THEN
    -- Step-1 match: no org exists for this sign-up. Keep the details for review only.
    IF r.status <> 'possible_duplicate' THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'expired');
    END IF;
    UPDATE public.directory_registrations
    SET step = 2, completed_at = pg_catalog.clock_timestamp(), details = coalesce(details, '{}'::jsonb) || v_clean
    WHERE id = r.id;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'status', 'received');
  END IF;

  IF o.id IS NULL
     OR r.status <> 'pending'
     OR coalesce(o.is_active, true) <> false
     OR o.list_in_directory <> false
     OR coalesce(o.is_premium, false) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'expired');
  END IF;

  UPDATE public.organizations SET
    contact_name      = coalesce(v_clean->>'contact_name', contact_name),
    phone             = coalesce(v_clean->>'phone', phone),
    fax               = coalesce(nullif(v_clean->>'fax', ''), fax),
    alt_phone         = coalesce(v_clean->>'alt_phone', alt_phone),
    website           = coalesce(v_clean->>'website', website),
    address           = coalesce(v_clean->>'address', address),
    address_line2     = coalesce(v_clean->>'address_line2', address_line2),
    city              = coalesce(v_clean->>'city', city),
    state             = coalesce(v_clean->>'state', state),
    zip               = coalesce(v_clean->>'zip', zip),
    description       = coalesce(v_clean->>'description', description),
    services_offered  = coalesce(v_clean->>'services_offered', services_offered),
    years_in_business = coalesce((v_clean->>'years_in_business')::integer, years_in_business),
    num_techs         = coalesce((v_clean->>'num_techs')::integer, num_techs),
    num_locations     = coalesce((v_clean->>'num_locations')::integer, num_locations),
    supported_brands  = CASE WHEN cardinality(v_brands) > 0 THEN v_brands ELSE supported_brands END,
    service_territories = CASE WHEN cardinality(v_terr) > 0 THEN v_terr ELSE service_territories END,
    specialties       = CASE WHEN cardinality(v_spec) > 0 THEN v_spec ELSE specialties END,
    updated_at        = pg_catalog.now()
  WHERE id = o.id;

  SELECT * INTO o FROM public.organizations WHERE id = v_org_id;
  v_match := public.directory_find_duplicate(
    r.name_norm, public.directory_norm_host(o.website), public.directory_norm_phone(o.phone), o.id);

  UPDATE public.directory_registrations SET
    step = 2,
    completed_at = pg_catalog.clock_timestamp(),
    status = CASE WHEN v_match IS NULL THEN 'pending' ELSE 'possible_duplicate' END,
    matched_organization_id = v_match
  WHERE id = r.id;

  RETURN pg_catalog.jsonb_build_object('ok', true, 'status', 'received');
END;
$$;


REVOKE ALL ON FUNCTION public.directory_registration_step2(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.directory_registration_step2(uuid, jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
