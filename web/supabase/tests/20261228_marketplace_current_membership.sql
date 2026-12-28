-- Local proof for 20261228_000991_marketplace_current_membership.sql.
-- Empty Postgres scratch database only. Never production.
-- Synthetic users and orgs 88501 / 88502.
--
--   createdb marketplace_membership_proof
--   psql "postgresql:///marketplace_membership_proof" -v ON_ERROR_STOP=1 \
--     -f web/supabase/tests/20261228_marketplace_current_membership.sql
--   dropdb marketplace_membership_proof
\set ON_ERROR_STOP on

DO $$ BEGIN
  IF to_regclass('public.marketplace_listings') IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to run: public.marketplace_listings already exists';
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;

CREATE TABLE public.organizations (
  id bigint PRIMARY KEY,
  type text,
  name text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  creator_shop_org_id bigint,
  storefront_enabled boolean NOT NULL DEFAULT false,
  storefront_slug text,
  storefront_bio text
);
CREATE TABLE public.organization_customers (
  customer_organization_id bigint NOT NULL,
  service_organization_id bigint NOT NULL
);
CREATE TABLE public.service_reports (
  id bigserial PRIMARY KEY,
  customer_organization_id bigint
);
CREATE TABLE public.service_tickets (
  id bigserial PRIMARY KEY,
  customer_organization_id bigint
);
CREATE TABLE public.directory_listing_invites (
  id bigserial PRIMARY KEY,
  organization_id bigint NOT NULL,
  consumed_by uuid,
  consumed_at timestamptz
);
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
GRANT SELECT, UPDATE ON public.organizations TO authenticated;
GRANT ALL ON public.organizations TO service_role;
CREATE TABLE public.user_profiles (id uuid PRIMARY KEY, organization_id bigint, role text);
CREATE TABLE public.organization_memberships (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL,
  organization_id bigint NOT NULL,
  role text
);

CREATE OR REPLACE FUNCTION public.is_active_org_member(p_org bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.organization_memberships m
    WHERE m.user_id = auth.uid() AND m.organization_id = p_org
  );
$$;
GRANT EXECUTE ON FUNCTION public.is_active_org_member(bigint) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_my_org_id() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT organization_id FROM public.user_profiles WHERE id = auth.uid() LIMIT 1;
$$;
GRANT EXECUTE ON FUNCTION public.get_my_org_id() TO authenticated;

CREATE OR REPLACE FUNCTION public.org_unclaimed_new(p_org bigint, p_created_at timestamptz)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT p_org IS NOT NULL
    AND p_created_at IS NOT NULL
    AND p_created_at > now() - interval '24 hours'
    AND NOT EXISTS (
      SELECT 1 FROM public.organization_customers oc
      WHERE oc.customer_organization_id = p_org
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.organization_memberships m
      WHERE m.organization_id = p_org
    );
$$;

CREATE OR REPLACE FUNCTION public.org_creator_access(p_org bigint, p_created_by uuid, p_created_at timestamptz)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT p_org IS NOT NULL
    AND p_created_by IS NOT NULL
    AND auth.uid() IS NOT NULL
    AND p_created_by = auth.uid()
    AND (
      public.is_active_org_member(p_org)
      OR (
        NOT EXISTS (
          SELECT 1 FROM public.organization_memberships m
          WHERE m.organization_id = p_org
        )
        AND EXISTS (
          SELECT 1 FROM public.organization_customers oc
          WHERE oc.customer_organization_id = p_org
            AND public.is_active_org_member(oc.service_organization_id)
        )
      )
      OR (
        public.org_unclaimed_new(p_org, p_created_at)
        AND NOT EXISTS (
          SELECT 1 FROM public.organizations o
          WHERE o.id = p_org
            AND o.creator_shop_org_id IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.service_reports r
          WHERE r.customer_organization_id = p_org
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.service_tickets t
          WHERE t.customer_organization_id = p_org
        )
      )
    );
$$;
GRANT EXECUTE ON FUNCTION public.org_unclaimed_new(bigint, timestamptz) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.org_creator_access(bigint, uuid, timestamptz) TO authenticated, service_role;

CREATE TABLE public.marketplace_listings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL,
  title text NOT NULL,
  status text DEFAULT 'active',
  created_by uuid,
  organization_id bigint,
  serial_number text,
  notes text,
  details jsonb DEFAULT '{}'::jsonb
);
ALTER TABLE public.marketplace_listings ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.marketplace_listings TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.marketplace_listings TO authenticated;
GRANT ALL ON public.marketplace_listings TO service_role;

CREATE POLICY "Anyone can view active listings" ON public.marketplace_listings
  FOR SELECT
  USING ((status = 'active'::text) OR (seller_id = auth.uid()));
CREATE POLICY "Authed users can create listings" ON public.marketplace_listings
  FOR INSERT
  WITH CHECK (seller_id = auth.uid());
CREATE POLICY "Authenticated can view active listings" ON public.marketplace_listings
  FOR SELECT TO authenticated
  USING (status = 'active'::text);
CREATE POLICY "Owners manage own listings" ON public.marketplace_listings
  USING ((seller_id = auth.uid()) OR (created_by = auth.uid()))
  WITH CHECK ((seller_id = auth.uid()) OR (created_by = auth.uid()));
CREATE POLICY "Sellers select own listings" ON public.marketplace_listings
  FOR SELECT TO authenticated
  USING (
    status = ANY (ARRAY['active'::text, 'open'::text, 'published'::text, 'sold'::text])
    OR seller_id = auth.uid()
    OR created_by = auth.uid()
    OR (organization_id IS NOT NULL AND public.is_active_org_member(organization_id))
  );

CREATE OR REPLACE FUNCTION public.marketplace_listing_private(p_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_build_object('serial_number', l.serial_number, 'notes', l.notes, 'details', l.details)
  FROM public.marketplace_listings l
  WHERE l.id = p_id
    AND auth.uid() IS NOT NULL
    AND (l.seller_id = auth.uid() OR l.created_by = auth.uid()
         OR (l.organization_id IS NOT NULL AND public.is_active_org_member(l.organization_id)));
$$;
GRANT EXECUTE ON FUNCTION public.marketplace_listing_private(uuid) TO authenticated, service_role;

CREATE TABLE public.marketplace_wanted (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by uuid NOT NULL,
  organization_id bigint NOT NULL,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'open'
);
CREATE TABLE public.marketplace_wanted_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wanted_id uuid NOT NULL REFERENCES public.marketplace_wanted(id),
  sender_id uuid NOT NULL,
  body text NOT NULL
);
ALTER TABLE public.marketplace_wanted ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_wanted_messages ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON public.marketplace_wanted TO authenticated;
GRANT SELECT, INSERT ON public.marketplace_wanted_messages TO authenticated;

CREATE OR REPLACE FUNCTION public.marketplace_wanted_can_manage(p_org bigint, p_created_by uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT auth.uid() IS NOT NULL
    AND (
      p_created_by = auth.uid()
      OR EXISTS (
        SELECT 1 FROM public.organization_memberships m
        WHERE m.user_id = auth.uid()
          AND m.organization_id = p_org
          AND lower(pg_catalog.btrim(coalesce(m.role, ''))) IN ('owner', 'admin', 'company_admin')
      )
    );
$$;
GRANT EXECUTE ON FUNCTION public.marketplace_wanted_can_manage(bigint, uuid) TO authenticated, service_role;

CREATE POLICY marketplace_wanted_member_select ON public.marketplace_wanted
  FOR SELECT TO authenticated
  USING (created_by = auth.uid() OR public.is_active_org_member(organization_id));
CREATE POLICY marketplace_wanted_update ON public.marketplace_wanted
  FOR UPDATE TO authenticated
  USING (public.marketplace_wanted_can_manage(organization_id, created_by))
  WITH CHECK (public.marketplace_wanted_can_manage(organization_id, created_by));
CREATE POLICY marketplace_wanted_messages_select ON public.marketplace_wanted_messages
  FOR SELECT TO authenticated
  USING (
    sender_id = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.marketplace_wanted w
      WHERE w.id = marketplace_wanted_messages.wanted_id
        AND (w.created_by = auth.uid() OR public.is_active_org_member(w.organization_id))
    )
  );

INSERT INTO auth.users (id) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001'),
  ('aaaaaaaa-0000-4000-8000-000000000002'),
  ('aaaaaaaa-0000-4000-8000-000000000003'),
  ('aaaaaaaa-0000-4000-8000-000000000004'),
  ('aaaaaaaa-0000-4000-8000-000000000005'),
  ('aaaaaaaa-0000-4000-8000-000000000006'),
  ('aaaaaaaa-0000-4000-8000-000000000007'),
  ('aaaaaaaa-0000-4000-8000-000000000008'),
  ('aaaaaaaa-0000-4000-8000-000000000009'),
  ('aaaaaaaa-0000-4000-8000-000000000010'),
  ('aaaaaaaa-0000-4000-8000-000000000011'),
  ('aaaaaaaa-0000-4000-8000-000000000012');
CREATE POLICY organizations_member_update ON public.organizations
  FOR UPDATE TO authenticated
  USING (public.org_creator_access(id, created_by, created_at))
  WITH CHECK (public.org_creator_access(id, created_by, created_at));
CREATE POLICY organizations_member_select ON public.organizations
  FOR SELECT TO authenticated
  USING (
    public.is_active_org_member(id)
    OR public.org_creator_access(id, created_by, created_at)
  );

INSERT INTO public.organizations (id, type, name, created_by, created_at, storefront_enabled, storefront_slug, storefront_bio)
VALUES
  (88501, 'parts_supplier', 'Cedar Parts', 'aaaaaaaa-0000-4000-8000-000000000001', now() - interval '10 days', true, 'cedar-parts', 'OEM parts'),
  (88502, 'vendor', 'Other Vendor', 'aaaaaaaa-0000-4000-8000-000000000001', now() - interval '10 days', false, NULL, NULL),
  (88503, 'service_company', 'Shop Co', 'aaaaaaaa-0000-4000-8000-000000000005', now() - interval '10 days', false, NULL, NULL),
  (88504, 'laser_clinic', 'CRM Clinic', 'aaaaaaaa-0000-4000-8000-000000000005', now() - interval '2 days', false, NULL, NULL),
  (88505, 'parts_supplier', 'New Supplier', 'aaaaaaaa-0000-4000-8000-000000000006', now(), false, NULL, NULL),
  (88506, 'parts_supplier', 'Founded Parts', 'aaaaaaaa-0000-4000-8000-000000000008', now() - interval '10 days', true, 'founded-parts', 'Founded'),
  (88508, 'parts_supplier', 'Former Founded', 'aaaaaaaa-0000-4000-8000-000000000009', now() - interval '10 days', false, NULL, NULL),
  (88509, 'parts_supplier', 'Claimed Parts', NULL, now() - interval '10 days', true, 'claimed-parts', 'Claimed'),
  (88510, 'parts_supplier', 'Rejoined Founded', 'aaaaaaaa-0000-4000-8000-000000000011', now() - interval '10 days', true, 'rejoined-founded', 'Founded'),
  (88511, 'parts_supplier', 'Rejoined Claimed', NULL, now() - interval '10 days', true, 'rejoined-claimed', 'Claimed');
INSERT INTO public.user_profiles (id, organization_id, role) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', 88501, 'owner'),
  ('aaaaaaaa-0000-4000-8000-000000000002', 88501, 'parts_supplier'),
  ('aaaaaaaa-0000-4000-8000-000000000003', 88501, 'fse'),
  ('aaaaaaaa-0000-4000-8000-000000000004', 88501, 'owner'),
  ('aaaaaaaa-0000-4000-8000-000000000005', 88503, 'fse'),
  ('aaaaaaaa-0000-4000-8000-000000000006', NULL, 'owner'),
  ('aaaaaaaa-0000-4000-8000-000000000007', 88503, 'fse'),
  ('aaaaaaaa-0000-4000-8000-000000000008', 88506, 'parts_supplier'),
  ('aaaaaaaa-0000-4000-8000-000000000009', 88508, 'parts_supplier'),
  ('aaaaaaaa-0000-4000-8000-000000000010', 88509, 'parts_supplier'),
  ('aaaaaaaa-0000-4000-8000-000000000011', 88510, 'fse'),
  ('aaaaaaaa-0000-4000-8000-000000000012', 88511, 'fse');
INSERT INTO public.organization_memberships (user_id, organization_id, role) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', 88501, 'owner'),
  ('aaaaaaaa-0000-4000-8000-000000000002', 88501, 'parts_supplier'),
  ('aaaaaaaa-0000-4000-8000-000000000003', 88501, 'fse'),
  ('aaaaaaaa-0000-4000-8000-000000000005', 88503, 'fse'),
  ('aaaaaaaa-0000-4000-8000-000000000008', 88506, 'parts_supplier'),
  ('aaaaaaaa-0000-4000-8000-000000000010', 88509, 'parts_supplier'),
  ('aaaaaaaa-0000-4000-8000-000000000011', 88510, 'fse'),
  ('aaaaaaaa-0000-4000-8000-000000000012', 88511, 'fse');
INSERT INTO public.organization_customers (customer_organization_id, service_organization_id)
VALUES (88504, 88503);
INSERT INTO public.directory_listing_invites (organization_id, consumed_by, consumed_at)
VALUES
  (88509, 'aaaaaaaa-0000-4000-8000-000000000010', now()),
  (88511, 'aaaaaaaa-0000-4000-8000-000000000012', now());
INSERT INTO public.marketplace_listings (id, seller_id, created_by, organization_id, title, status)
VALUES
  ('11111111-0000-4000-8000-000000000008', 'aaaaaaaa-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000002', 88506, 'Founded teammate', 'draft'),
  ('11111111-0000-4000-8000-000000000011', 'aaaaaaaa-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000002', 88510, 'Rejoined founder teammate', 'draft'),
  ('11111111-0000-4000-8000-000000000012', 'aaaaaaaa-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000002', 88511, 'Rejoined claimant teammate', 'draft');
INSERT INTO public.marketplace_wanted (id, created_by, organization_id, title, status)
VALUES
  ('22222222-0000-4000-8000-000000000008', 'aaaaaaaa-0000-4000-8000-000000000002', 88506, 'Founded wanted', 'open'),
  ('22222222-0000-4000-8000-000000000011', 'aaaaaaaa-0000-4000-8000-000000000002', 88510, 'Rejoined founder wanted', 'open'),
  ('22222222-0000-4000-8000-000000000012', 'aaaaaaaa-0000-4000-8000-000000000002', 88511, 'Rejoined claimant wanted', 'open');
-- user 4 is a former member: profile still names the org, membership is gone.
-- user 7 is a former shop member: created nothing, membership on the shop is gone.

INSERT INTO public.marketplace_listings (id, seller_id, created_by, organization_id, title, status, serial_number, notes, details)
VALUES
  ('11111111-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000003', 88501, 'Tech listing', 'draft', 'SN-1', 'note', '{"sku":"A"}'),
  ('11111111-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000004', 'aaaaaaaa-0000-4000-8000-000000000004', 88501, 'Former listing', 'draft', 'SN-2', 'secret', '{"sku":"B"}'),
  ('11111111-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000004', 'aaaaaaaa-0000-4000-8000-000000000004', NULL, 'Personal listing', 'draft', 'SN-3', 'mine', '{"sku":"C"}'),
  ('11111111-0000-4000-8000-000000000004', 'aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000003', 88501, 'Public listing', 'active', 'SN-4', 'public', '{"sku":"D"}');

INSERT INTO public.marketplace_wanted (id, created_by, organization_id, title, status)
VALUES ('22222222-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000004', 88501, 'Need a laser', 'closed');
INSERT INTO public.marketplace_wanted_messages (wanted_id, sender_id, body)
VALUES ('22222222-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002', 'We have one');

\ir ../migrations/20261228_000991_marketplace_current_membership.sql
\ir ../migrations/20261228_000991_marketplace_current_membership.sql

CREATE FUNCTION pg_temp.as_user(uid text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', uid, false)::text::void
$$;

-- Current owner can manage a teammate listing and read private fields.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000001');
SET ROLE authenticated;
DO $$ BEGIN
  IF public.marketplace_listing_private('11111111-0000-4000-8000-000000000001') IS NULL THEN
    RAISE EXCEPTION 'FAIL owner private fields';
  END IF;
  UPDATE public.marketplace_listings SET title = 'Owner edit' WHERE id = '11111111-0000-4000-8000-000000000001';
  IF (SELECT title FROM public.marketplace_listings WHERE id = '11111111-0000-4000-8000-000000000001') IS DISTINCT FROM 'Owner edit' THEN
    RAISE EXCEPTION 'FAIL owner manage';
  END IF;
  RAISE NOTICE 'PASS current owner manages a teammate listing';
END $$;
RESET ROLE;

-- Current creator can manage their own listing.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000003');
SET ROLE authenticated;
DO $$ BEGIN
  UPDATE public.marketplace_listings SET notes = 'tech note' WHERE id = '11111111-0000-4000-8000-000000000001';
  IF (SELECT notes FROM public.marketplace_listings WHERE id = '11111111-0000-4000-8000-000000000001') IS DISTINCT FROM 'tech note' THEN
    RAISE EXCEPTION 'FAIL creator manage';
  END IF;
  RAISE NOTICE 'PASS current member manages a listing they created';
END $$;
RESET ROLE;

-- Current owner can change organization-wide storefront settings.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000001');
SET ROLE authenticated;
DO $$ BEGIN
  UPDATE public.organizations
     SET name = 'Cedar Parts Admin', storefront_enabled = false, storefront_slug = 'cedar-admin'
   WHERE id = 88501;
  IF (SELECT name FROM public.organizations WHERE id = 88501) IS DISTINCT FROM 'Cedar Parts Admin' THEN
    RAISE EXCEPTION 'FAIL owner storefront settings';
  END IF;
  RAISE NOTICE 'PASS current owner changes storefront settings';
END $$;
RESET ROLE;

-- Client updates cannot change organization type, including a current owner.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000001');
SET ROLE authenticated;
DO $$ DECLARE n int; BEGIN
  BEGIN
    UPDATE public.organizations SET type = 'laser_clinic' WHERE id = 88501;
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege THEN
    n := 0;
  END;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL owner changed organization type';
  END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF (SELECT type FROM public.organizations WHERE id = 88501) IS DISTINCT FROM 'parts_supplier' THEN
    RAISE EXCEPTION 'FAIL organization type changed';
  END IF;
  RAISE NOTICE 'PASS client updates cannot change organization type';
END $$;

-- Current parts_supplier cannot change storefront settings, but can still manage their own listing.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000002');
SET ROLE authenticated;
DO $$ DECLARE n int; BEGIN
  BEGIN
    UPDATE public.organizations SET storefront_enabled = true, name = 'Supplier rename' WHERE id = 88501;
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege THEN
    n := 0;
  END;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL parts_supplier changed storefront settings';
  END IF;
  IF (SELECT name FROM public.organizations WHERE id = 88501) IS DISTINCT FROM 'Cedar Parts Admin' THEN
    RAISE EXCEPTION 'FAIL storefront name changed by parts_supplier';
  END IF;
  INSERT INTO public.marketplace_listings (id, seller_id, created_by, organization_id, title, status)
  VALUES ('11111111-0000-4000-8000-000000000007', 'aaaaaaaa-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000002', 88501, 'Supplier own', 'draft');
  UPDATE public.marketplace_listings SET title = 'Supplier own edit' WHERE id = '11111111-0000-4000-8000-000000000007';
  IF (SELECT title FROM public.marketplace_listings WHERE id = '11111111-0000-4000-8000-000000000007') IS DISTINCT FROM 'Supplier own edit' THEN
    RAISE EXCEPTION 'FAIL parts_supplier own listing manage';
  END IF;
  BEGIN
    UPDATE public.organizations SET type = 'laser_clinic' WHERE id = 88501;
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege THEN
    n := 0;
  END;
  IF n <> 0 OR (SELECT type FROM public.organizations WHERE id = 88501) IS DISTINCT FROM 'parts_supplier' THEN
    RAISE EXCEPTION 'FAIL parts_supplier changed organization type';
  END IF;
  RAISE NOTICE 'PASS current parts_supplier cannot change storefront settings and still manages their own listing';
END $$;
RESET ROLE;

-- Shop creator can rename a CRM clinic that still has no members.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000005');
SET ROLE authenticated;
DO $$ BEGIN
  UPDATE public.organizations SET name = 'CRM Clinic Renamed' WHERE id = 88504;
  IF (SELECT name FROM public.organizations WHERE id = 88504) IS DISTINCT FROM 'CRM Clinic Renamed' THEN
    RAISE EXCEPTION 'FAIL CRM clinic rename';
  END IF;
  RAISE NOTICE 'PASS shop creator renames a CRM clinic with no members';
END $$;
RESET ROLE;

-- Creator can rename a newly created unclaimed organization during onboarding.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000006');
SET ROLE authenticated;
DO $$ BEGIN
  UPDATE public.organizations SET name = 'New Supplier Onboarding' WHERE id = 88505;
  IF (SELECT name FROM public.organizations WHERE id = 88505) IS DISTINCT FROM 'New Supplier Onboarding' THEN
    RAISE EXCEPTION 'FAIL onboarding rename';
  END IF;
  RAISE NOTICE 'PASS creator renames a newly created unclaimed organization';
END $$;
RESET ROLE;

-- Former shop member cannot rename the CRM clinic.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000007');
SET ROLE authenticated;
DO $$ DECLARE n int; BEGIN
  BEGIN
    UPDATE public.organizations SET name = 'Former shop rename' WHERE id = 88504;
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege THEN
    n := 0;
  END;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL former shop member renamed CRM clinic';
  END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF (SELECT name FROM public.organizations WHERE id = 88504) IS DISTINCT FROM 'CRM Clinic Renamed' THEN
    RAISE EXCEPTION 'FAIL former shop member renamed CRM clinic';
  END IF;
  RAISE NOTICE 'PASS former shop member cannot rename a CRM clinic';
END $$;

-- Former supplier member cannot rename the supplier organization.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000004');
SET ROLE authenticated;
DO $$ DECLARE n int; BEGIN
  BEGIN
    UPDATE public.organizations SET name = 'Former supplier rename' WHERE id = 88501;
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege THEN
    n := 0;
  END;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL former member renamed supplier organization';
  END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF (SELECT name FROM public.organizations WHERE id = 88501) IS DISTINCT FROM 'Cedar Parts Admin' THEN
    RAISE EXCEPTION 'FAIL former member renamed supplier organization';
  END IF;
  RAISE NOTICE 'PASS former member cannot rename a supplier organization';
END $$;

-- Current supplier founder with role parts_supplier can rename, change storefront settings,
-- and manage a teammate listing and Wanted post.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000008');
SET ROLE authenticated;
DO $$ BEGIN
  UPDATE public.organizations
     SET name = 'Founded Parts West', storefront_enabled = false
   WHERE id = 88506;
  IF (SELECT name FROM public.organizations WHERE id = 88506) IS DISTINCT FROM 'Founded Parts West' THEN
    RAISE EXCEPTION 'FAIL supplier founder rename or storefront';
  END IF;
  UPDATE public.marketplace_listings SET title = 'Founder edit' WHERE id = '11111111-0000-4000-8000-000000000008';
  IF (SELECT title FROM public.marketplace_listings WHERE id = '11111111-0000-4000-8000-000000000008') IS DISTINCT FROM 'Founder edit' THEN
    RAISE EXCEPTION 'FAIL supplier founder listing manage';
  END IF;
  IF NOT public.marketplace_wanted_can_manage(88506, 'aaaaaaaa-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL supplier founder wanted manage';
  END IF;
  RAISE NOTICE 'PASS current supplier founder manages name, storefront, listings, and Wanted posts';
END $$;
RESET ROLE;

-- Current directory claimant is recorded on consumed_by. Client org updates still
-- follow org_creator_access; the principal check is what grants manage rights.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000010');
SET ROLE authenticated;
DO $$ BEGIN
  IF NOT public.marketplace_supplier_org_principal(88509) THEN
    RAISE EXCEPTION 'FAIL supplier claimant principal';
  END IF;
  IF NOT public.marketplace_listing_is_org_admin(88509) THEN
    RAISE EXCEPTION 'FAIL supplier claimant manage rights';
  END IF;
  RAISE NOTICE 'PASS current supplier claimant is a current organization principal';
END $$;
RESET ROLE;

-- A founder or claimant who left and rejoined as fse keeps only that role.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000011');
SET ROLE authenticated;
DO $$ DECLARE n int; BEGIN
  IF public.marketplace_supplier_org_principal(88510) THEN
    RAISE EXCEPTION 'FAIL rejoined founder principal';
  END IF;
  IF public.marketplace_listing_is_org_admin(88510) THEN
    RAISE EXCEPTION 'FAIL rejoined founder org admin';
  END IF;
  BEGIN
    UPDATE public.organizations
       SET name = 'Rejoined founder rename', storefront_enabled = false
     WHERE id = 88510;
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege THEN
    n := 0;
  END;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL rejoined founder renamed or changed storefront';
  END IF;
  UPDATE public.marketplace_listings SET title = 'rejoined founder edit' WHERE id = '11111111-0000-4000-8000-000000000011';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL rejoined founder managed a teammate listing';
  END IF;
  IF public.marketplace_wanted_can_manage(88510, 'aaaaaaaa-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL rejoined founder wanted manage';
  END IF;
  RAISE NOTICE 'PASS founder who rejoins as fse loses organization-wide rights';
END $$;
RESET ROLE;
DO $$ BEGIN
  IF (SELECT name FROM public.organizations WHERE id = 88510) IS DISTINCT FROM 'Rejoined Founded' THEN
    RAISE EXCEPTION 'FAIL rejoined founder renamed organization';
  END IF;
END $$;

SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000012');
SET ROLE authenticated;
DO $$ DECLARE n int; BEGIN
  IF public.marketplace_supplier_org_principal(88511) THEN
    RAISE EXCEPTION 'FAIL rejoined claimant principal';
  END IF;
  IF public.marketplace_listing_is_org_admin(88511) THEN
    RAISE EXCEPTION 'FAIL rejoined claimant org admin';
  END IF;
  UPDATE public.marketplace_listings SET title = 'rejoined claimant edit' WHERE id = '11111111-0000-4000-8000-000000000012';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL rejoined claimant managed a teammate listing';
  END IF;
  IF public.marketplace_wanted_can_manage(88511, 'aaaaaaaa-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL rejoined claimant wanted manage';
  END IF;
  RAISE NOTICE 'PASS claimant who rejoins as fse loses organization-wide rights';
END $$;
RESET ROLE;

-- Former supplier founder cannot rename.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000009');
SET ROLE authenticated;
DO $$ DECLARE n int; BEGIN
  BEGIN
    UPDATE public.organizations SET name = 'Former founder rename' WHERE id = 88508;
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege THEN
    n := 0;
  END;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL former supplier founder renamed organization';
  END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF (SELECT name FROM public.organizations WHERE id = 88508) IS DISTINCT FROM 'Former Founded' THEN
    RAISE EXCEPTION 'FAIL former supplier founder renamed organization';
  END IF;
  RAISE NOTICE 'PASS former supplier founder cannot rename the organization';
END $$;

-- Current parts_supplier cannot manage a teammate listing.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000002');
SET ROLE authenticated;
DO $$ DECLARE n int; BEGIN
  UPDATE public.marketplace_listings SET title = 'supplier edit' WHERE id = '11111111-0000-4000-8000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL parts_supplier managed a teammate listing';
  END IF;
  RAISE NOTICE 'PASS current parts_supplier cannot manage a teammate listing';
END $$;
RESET ROLE;

-- Former member cannot manage or read private fields of the org listing.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000004');
SET ROLE authenticated;
DO $$ DECLARE n int; BEGIN
  IF public.marketplace_listing_private('11111111-0000-4000-8000-000000000002') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL former member private fields';
  END IF;
  UPDATE public.marketplace_listings SET title = 'former edit' WHERE id = '11111111-0000-4000-8000-000000000002';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL former member updated org listing';
  END IF;
  IF public.marketplace_listing_private('11111111-0000-4000-8000-000000000003') IS NULL THEN
    RAISE EXCEPTION 'FAIL personal listing private fields';
  END IF;
  UPDATE public.marketplace_listings SET title = 'personal edit' WHERE id = '11111111-0000-4000-8000-000000000003';
  IF (SELECT title FROM public.marketplace_listings WHERE id = '11111111-0000-4000-8000-000000000003') IS DISTINCT FROM 'personal edit' THEN
    RAISE EXCEPTION 'FAIL personal listing manage';
  END IF;
  IF public.marketplace_wanted_can_manage(88501, 'aaaaaaaa-0000-4000-8000-000000000004') THEN
    RAISE EXCEPTION 'FAIL former member wanted manage';
  END IF;
  IF EXISTS (SELECT 1 FROM public.marketplace_wanted WHERE id = '22222222-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL former member read closed wanted post';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.marketplace_wanted_messages
    WHERE wanted_id = '22222222-0000-4000-8000-000000000001'
      AND sender_id <> 'aaaaaaaa-0000-4000-8000-000000000004'
  ) THEN
    RAISE EXCEPTION 'FAIL former member read wanted messages';
  END IF;
  RAISE NOTICE 'PASS former member loses org listing, private fields, and Wanted access';
END $$;
RESET ROLE;

-- Current owner can still read the closed Wanted post and its messages.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000001');
SET ROLE authenticated;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.marketplace_wanted WHERE id = '22222222-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL current owner wanted read';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.marketplace_wanted_messages WHERE wanted_id = '22222222-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL current owner wanted messages';
  END IF;
  RAISE NOTICE 'PASS current owner still reads Wanted posts and messages';
END $$;
RESET ROLE;

-- Anonymous readers see an active listing and cannot insert or read a draft.
SELECT pg_temp.as_user('');
SET ROLE anon;
DO $$ DECLARE n int; BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.marketplace_listings WHERE id = '11111111-0000-4000-8000-000000000004') THEN
    RAISE EXCEPTION 'FAIL anonymous active listing read';
  END IF;
  IF EXISTS (SELECT 1 FROM public.marketplace_listings WHERE id = '11111111-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL anonymous draft listing read';
  END IF;
  BEGIN
    INSERT INTO public.marketplace_listings (seller_id, title, status, organization_id)
    VALUES ('aaaaaaaa-0000-4000-8000-000000000003', 'anon insert', 'draft', NULL);
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege OR check_violation THEN
    n := 0;
  END;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL anonymous listing insert';
  END IF;
  RAISE NOTICE 'PASS anonymous user reads active listings only and cannot insert';
END $$;
RESET ROLE;

-- A personal listing with no organization can still be created and read.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000004');
SET ROLE authenticated;
DO $$ BEGIN
  INSERT INTO public.marketplace_listings (id, seller_id, created_by, organization_id, title, status)
  VALUES ('11111111-0000-4000-8000-000000000005', 'aaaaaaaa-0000-4000-8000-000000000004', 'aaaaaaaa-0000-4000-8000-000000000004', NULL, 'Android personal', 'draft');
  IF NOT EXISTS (SELECT 1 FROM public.marketplace_listings WHERE id = '11111111-0000-4000-8000-000000000005') THEN
    RAISE EXCEPTION 'FAIL personal listing insert or read';
  END IF;
  RAISE NOTICE 'PASS personal listing stays available without an organization';
END $$;
RESET ROLE;

-- A current member can create and read an organization draft.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000003');
SET ROLE authenticated;
DO $$ BEGIN
  INSERT INTO public.marketplace_listings (id, seller_id, created_by, organization_id, title, status)
  VALUES ('11111111-0000-4000-8000-000000000006', 'aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000003', 88501, 'Member draft', 'draft');
  IF NOT EXISTS (SELECT 1 FROM public.marketplace_listings WHERE id = '11111111-0000-4000-8000-000000000006') THEN
    RAISE EXCEPTION 'FAIL current member org listing insert or read';
  END IF;
  RAISE NOTICE 'PASS current member creates and reads an organization listing';
END $$;
RESET ROLE;

-- A former member cannot create an organization listing or read its draft.
-- The public active listing stays visible.
SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000004');
SET ROLE authenticated;
DO $$ DECLARE n int; BEGIN
  BEGIN
    INSERT INTO public.marketplace_listings (seller_id, created_by, organization_id, title, status)
    VALUES (
      'aaaaaaaa-0000-4000-8000-000000000004',
      'aaaaaaaa-0000-4000-8000-000000000004',
      88501,
      'former org insert',
      'draft'
    );
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege OR check_violation THEN
    n := 0;
  END;
  IF n <> 0 THEN
    RAISE EXCEPTION 'FAIL former member created an organization listing';
  END IF;
  IF EXISTS (SELECT 1 FROM public.marketplace_listings WHERE id = '11111111-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL former member read an old organization draft';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.marketplace_listings WHERE id = '11111111-0000-4000-8000-000000000004') THEN
    RAISE EXCEPTION 'FAIL former member lost public active listing read';
  END IF;
  RAISE NOTICE 'PASS former member cannot create or read an old organization draft';
END $$;
RESET ROLE;

-- No remaining permissive policy grants the former seller the old draft.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'marketplace_listings'
      AND policyname = 'Anyone can view active listings'
      AND qual = '((status = ''active''::text) OR (seller_id = auth.uid()))'
  ) THEN
    RAISE EXCEPTION 'FAIL read policy still lets a seller read every own listing';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'marketplace_listings'
      AND policyname = 'Authed users can create listings'
      AND with_check = '(seller_id = auth.uid())'
  ) THEN
    RAISE EXCEPTION 'FAIL insert policy still checks only the seller';
  END IF;
  RAISE NOTICE 'PASS remaining listing policies do not restore the former-member access';
END $$;

\ir ../migrations/20261228_000991_marketplace_current_membership_rollback.sql

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'marketplace_listings'
      AND policyname = 'Authed users can create listings'
      AND with_check = '(seller_id = auth.uid())'
  ) THEN
    RAISE EXCEPTION 'FAIL rollback insert policy';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'marketplace_listings'
      AND policyname = 'Anyone can view active listings'
      AND qual = '((status = ''active''::text) OR (seller_id = auth.uid()))'
  ) THEN
    RAISE EXCEPTION 'FAIL rollback read policy';
  END IF;
  RAISE NOTICE 'PASS rollback restores the live insert and read policies';
END $$;

SELECT pg_temp.as_user('aaaaaaaa-0000-4000-8000-000000000001');
SET ROLE authenticated;
DO $$ BEGIN
  UPDATE public.organizations SET name = 'Rollback rename', storefront_bio = 'rollback bio' WHERE id = 88501;
  IF (SELECT name FROM public.organizations WHERE id = 88501) IS DISTINCT FROM 'Rollback rename' THEN
    RAISE EXCEPTION 'FAIL rollback storefront settings guard';
  END IF;
  RAISE NOTICE 'PASS rollback removes the storefront settings guard';
END $$;
RESET ROLE;

\ir ../migrations/20261228_000991_marketplace_current_membership.sql

SELECT '000991 proof ok' AS status;
